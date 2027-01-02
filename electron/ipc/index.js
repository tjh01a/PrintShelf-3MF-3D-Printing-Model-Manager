'use strict';
/**
 * 全部 IPC handler。channel 统一为 'shelf:<方法名>'，与 preload 的 METHODS 表一一对应。
 * 约定：失败直接 throw（message 为可读中文），由渲染层 api.js 统一转成 Toast。
 */
const { ipcMain, dialog, shell, clipboard, BrowserWindow, app } = require('electron');
const fs = require('fs');
const path = require('path');
const cpaths = require('../../src/core/paths');
const U = require('../../src/core/utils');
const classify = require('../../src/core/classify');
const { cnMakerWorldUrl, resolveRecordSource } = require('../../src/core/source-urls');
const { safeWebUrl, trustedSourceUrl } = require('../../src/core/safe-url');
const camera = require('../../src/core/camera');
const ffmpeg = require('../../src/core/ffmpeg');
const cameraRtsp = require('../../src/core/camera-rtsp');
const go2rtc = require('../../src/core/go2rtc');

/**
 * IPC 错误统一中文包装：core 层抛出的原始错误常是英文（ENOENT / ECONNREFUSED /
 * Unexpected token ...），个别还带整段 stack。渲染层只负责弹 Toast，这里先变成人话，
 * 只保留第一行，杜绝把英文堆栈直接甩给用户；业务自己写好的中文提示原样透传。
 */
const NODE_ERR_CN = {
  ENOENT: '找不到指定的文件或目录',
  EACCES: '没有访问权限',
  EPERM: '操作被系统拒绝',
  EEXIST: '目标已存在',
  ENOTDIR: '路径不是目录',
  EISDIR: '目标是目录而不是文件',
  ECONNREFUSED: '连接被拒绝，请检查设备是否在线',
  ETIMEDOUT: '连接超时，请检查网络或设备',
  ENOTFOUND: '找不到主机，请检查地址是否正确',
  EINVAL: '参数无效',
};
function toUserError(e) {
  let raw = (e && e.message) ? e.message : String(e || '');
  raw = String(raw).replace(/^Error:\s*/, '').split('\n')[0].trim();
  if (!raw) return new Error('操作失败，请稍后重试');
  if (/[\u4e00-\u9fa5]/.test(raw)) return new Error(raw);
  const code = /^([A-Z]{2,})\b/.exec(raw);
  if (code && NODE_ERR_CN[code[1]]) {
    return new Error('操作失败：' + NODE_ERR_CN[code[1]] + '（' + raw + '）');
  }
  return new Error('操作失败：' + raw);
}

/**
 * MakerWorld 中国站与国际站是两套**独立的模型库**，同一个作品的 ID 不一样
 * （实测：国际站 models/3377037 在中国站返回「模型不存在」）。
 * 所以不能自动换域名，也不能靠 HTTP 状态码探测（两站对非浏览器请求都返回 403）。
 * 这里只按用户的设置决定：开启「优先中国站」才换域名，换完是否存在由站点自己提示。
 */

/**
 * 统一取一帧：显式 cameraUrl 优先，其次按机型走各自的通道。
 * 返回值里带 staleSec —— U1 的 monitor.jpg 会停更（摄像头没插/没启动时），
 * 界面必须如实显示「画面停在几点」，而不是把旧画面当实时。
 */
async function takeCamShot(p) {
  if (p.cameraUrl) {
    const r = await camera.httpFrame(p.cameraUrl);
    if (!r.ok) throw new Error(r.error || '取画面失败');
    return { buf: r.frames[0], staleSec: 0, source: 'url' };
  }
  if (p.kind === 'bambu') {
    const r = await camera.captureFrame({ host: p.ip, accessCode: p.accessCode });
    if (!r.ok) throw new Error(r.error || '取画面失败');
    return { buf: r.frames[0], staleSec: 0, source: 'bambu' };
  }
  // 快造 U1：优先 Moonraker webcam 实时快照；不可用时才主动抓拍，
  // 再不行退回打印机上的 monitor.jpg，并由 staleSec/static 如实标注。
  const opts = { host: p.ip, port: p.cameraPort || p.port, cameraUrl: p.cameraUrl };
  const live = await camera.snapmakerLiveFrame(opts);
  if (live.ok) {
    return {
      buf: live.frames[0], staleSec: live.staleSec || 0,
      source: live.source || 'u1-live', static: !!live.static, cached: !!live.cached,
    };
  }
  const r = await camera.snapmakerFrame(opts);
  if (!r.ok) throw new Error(r.error || '取画面失败');
  return {
    buf: r.frames[0], staleSec: r.staleSec || 0,
    source: r.source || '', static: !!r.static,
    notice: live.error || '',
  };
}

function registerIpc(services, { getWindow = () => null } = {}) {
  const lib = () => services.library;
  const store = () => services.store;
  const win = () => getWindow() || BrowserWindow.getFocusedWindow();

  /** 写操作前自动快照，供 api.undo() / Ctrl+Z 使用 */
  const snap = (ids) => { try { services.snapshot(ids); } catch (_) { /* 不影响主流程 */ } };

  const handlers = {
    // ---------------- 应用 ----------------
    bootstrap: () => services.bootstrap(),
    getInfo: () => services.getInfo(),
    openDataDir: async () => {
      const dir = cpaths.getDataDir();
      cpaths.ensureDirs();
      const err = await shell.openPath(dir);
      if (err) throw new Error('打开数据目录失败：' + err);
      return dir;
    },
    win: (action) => {
      const w = getWindow();
      if (!w) return;
      if (action === 'min') w.minimize();
      else if (action === 'reload') w.reload();
      else if (action === 'max') w.isMaximized() ? w.unmaximize() : w.maximize();
      else if (action === 'close') w.close();
    },
    openExternal: async (url) => {
      // SEC-01：只放行公网 http/https；file/javascript/data/自定义协议与内网地址一律拒绝
      const safe = safeWebUrl(url);
      if (!safe) throw new Error('仅支持打开 http/https 网页链接');
      let target = safe;
      try {
        const s = store().getSettings() || {};
        if (!s.ui || s.ui.makerWorldCn !== false) target = cnMakerWorldUrl(safe) || safe;
      } catch (_) { /* 读设置失败就按原链接打开 */ }
      await shell.openExternal(target);
    },

    /**
     * 按当前站点设置打开某条模型的来源页。
     * 两站模型 ID 不通用：优先用 DesignModelId 查目标站；查不到就回退另一站，
     * 并通过 fallback 告诉渲染层弹一句提示，而不是把用户丢到 404 页面。
     */
    openSource: async (id) => {
      const st = store();
      const rec = (st.getLibrary() || {}).models || {};
      const model = rec[String(id)];
      if (!model) throw new Error('模型不存在或已被移除');
      const s = st.getSettings() || {};
      const ui = s.ui || {};
      const region = ui.makerWorldRegion === 'cn' || ui.makerWorldRegion === 'global'
        ? ui.makerWorldRegion
        : (/^zh/i.test(String(ui.language || 'zh-CN')) ? 'cn' : 'global');

      let r = await resolveRecordSource(st, model, region);
      let fallback = null;
      let url = r.url;
      if (!url) {
        const other = region === 'cn' ? 'global' : 'cn';
        r = await resolveRecordSource(st, model, other);
        if (r.url) { url = r.url; fallback = other; }
      }
      if (!url && model.sourceUrl) url = safeWebUrl(model.sourceUrl);
      if (!url) throw new Error('这条模型没有可用的来源链接');
      // 打开前再校验一次：旧数据/导入数据/渲染层传值都不能默认可信。
      // 自动回填的来源必须是受支持平台作品页；用户手填的允许是任意 http(s) 网页。
      const safe = trustedSourceUrl(url)
        || (model.sourceUrlAuto === true ? null : safeWebUrl(url));
      if (!safe) throw new Error('来源链接无效，已阻止打开');
      await shell.openExternal(safe);
      return { url: safe, region, fallback };
    },

    // ---------------- 查询 ----------------
    // version 随查询结果一起回：渲染层用它判断内存快照是否过期，避免为版本号再开一次 IPC
    query: (q) => Object.assign(lib().query(q || {}), { version: store().getVersion() }),
    nlParse: (text) => services.nlParse(text || ''),
    // I · 周报 / 成就 / 护照
    weeklyReport: (weekOffset) => services.weeklyReport(weekOffset),
    achievementsList: (opts) => services.achievementsList(opts || {}),
    passportGet: (id) => services.passportGet(id),
    passportUpdate: (id, patch) => services.passportUpdate(id, patch || {}),
    passportCsv: () => services.passportCsv(),
    // G · 以图搜图
    imgHashStatus: () => services.imgHashStatus(),
    imgHashRun: (opts) => services.imgHashRun(opts || {}),
    imgHashStop: () => services.imgHashStop(),
    imgFindSimilar: (payload) => services.imgFindSimilar(payload || {}),
    imgPickFile: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择要搜索的图片',
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        properties: ['openFile'],
      });
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) ? r.filePaths[0] : null;
    },
    get: (id) => lib().get(id),
    stats: () => lib().stats(),
    smartCounts: () => lib().smartCounts(),
    roulette: () => lib().roulette(),

    // ---------------- 模型写操作 ----------------
    update: async (id, patch) => { snap([id]); return lib().update(id, patch); },
    bulk: async (ids, patch) => { snap(ids); return lib().bulk(ids, patch); },
    rename: async (id, t) => { snap([id]); return lib().rename(id, t); },
    renameFile: (id, name) => lib().renameFile(id, name),
    remove: async (ids) => { snap(ids); return lib().remove(ids); },
    setPrintStatus: async (ids, status) => { snap(ids); return lib().setPrintStatus(ids, status); },
    markOpened: (id) => lib().markOpened(id),
    relink: async (id, p) => { snap([id]); return lib().relink(id, p); },
    findRelinkCandidates: (id) => lib().findRelinkCandidates(id),
    undo: () => services.undo(),

    // 移入回收站：成功后才移出索引。与隔离区、智能合并共用 services 里的同一份实现。
    trash: (ids) => services.trashIds(ids),

    // ---------------- 整理 · B 隔离区 / C 智能合并 / A 几何指纹 ----------------
    brokenList: () => services.brokenList(),
    brokenRetry: (ids) => services.brokenRetry(ids),
    brokenRepair: (id, opts) => services.brokenRepair(id, opts || {}),
    brokenQuarantine: (ids) => services.brokenQuarantine(ids),
    brokenRestore: (ids) => services.brokenRestore(ids),
    brokenForget: (ids) => services.brokenForget(ids),
    shapeStatus: () => services.shapeStatus(),
    shapeRun: (opts) => services.shapeRun(opts || {}),
    shapeStop: () => services.shapeStop(),
    dupMergePreview: () => services.mergePreview(),
    dupMergeApply: (selection, opts) => services.mergeApply(selection || {}, opts || {}),
    dupAliases: (id) => services.aliasesOf(id),
    aliasDetach: (ids) => services.aliasDetach(ids),

    reveal: async (idOrPath) => {
      const rec = lib().get(idOrPath);
      const p = rec ? rec.path : U.normalizePath(String(idOrPath || ''));
      if (!p || !fs.existsSync(p)) throw new Error('文件不存在：' + (p || '未知路径'));
      shell.showItemInFolder(p);
    },
    copyPath: (id) => {
      const rec = lib().get(id);
      if (!rec) throw new Error('找不到该模型');
      clipboard.writeText(rec.path);
      return rec.path;
    },

    // ---------------- 分类 / 标签 / 视图 ----------------
    categories: () => lib().categories(),
    categoryCreate: (p) => lib().categoryCreate(p),
    categoryUpdate: (id, p) => lib().categoryUpdate(id, p),
    // 预设词库自动分类（docs/12）：force 忽略总开关，用户显式点「立即分类」时用
    classifyRun: (opts) => classify.classifyUncategorized(store(), { force: !(opts && opts.startup) }),
    classifySkipUnmatched: (ids, opts) => classify.skipUnmatched(store(), ids, opts),
    classifyUndo: () => classify.undoAutoClassified(store()),
    classifyPreset: () => classify.presetRules((store().getLibrary() || {}).categories || [], ((store().getSettings() || {}).ui || {}).language),
    categoryDelete: async (id, moveTo = null) => { snap(Object.keys(store().getLibrary().models || {})); return lib().categoryDelete(id, moveTo); },
    tags: () => lib().tags(),
    tagCreate: (p) => lib().tagCreate(p),
    tagUpdate: (id, p) => lib().tagUpdate(id, p),
    tagDelete: async (id) => { snap(Object.keys(store().getLibrary().models || {})); return lib().tagDelete(id); },
    tagAssign: async (ids, tagIds, mode) => { snap(ids); return lib().tagAssign(ids, tagIds, mode); },
    views: () => lib().views(),
    viewSave: (p) => lib().viewSave(p),
    viewDelete: (id) => lib().viewDelete(id),

    // ---------------- 扫描与目录 ----------------
    scanStart: (opts) => services.scanStart(opts || {}),
    scanCancel: () => { services.scanner.cancel(); return { ok: true }; },
    scanStatus: () => services.scanStatus(),
    folders: () => services.folders(),
    drivesList: () => services.drivesList(),
    folderAdd: (p) => services.folderAdd(p),
    folderUpdate: (id, p) => services.folderUpdate(id, p),
    folderRemove: (id) => services.folderRemove(id),
    watchRefresh: () => { services.refreshWatch(); return { ok: true }; },

    // ---------------- 27 · 切片模型（独立于模型库） ----------------
    slicedList: (opts) => services.sliced.list(opts || {}),
    slicedStats: () => services.sliced.stats(),
    slicedFolders: () => services.sliced.folders(),
    slicedFolderAdd: (p) => services.sliced.addFolder(p),
    slicedFolderRemove: (id) => services.sliced.removeFolder(id),
    slicedScan: (opts) => services.sliced.scan(opts || {}),
    slicedScanStatus: () => services.sliced.scanStatus(),
    slicedGet: (id) => services.sliced.get(id),
    slicedRemove: (ids) => services.sliced.remove(ids),
    slicedReveal: (id) => {
      const rec = services.sliced.get(id);
      if (!rec) throw new Error('切片记录不存在或已被移除');
      if (!fs.existsSync(rec.path)) throw new Error('文件不存在：' + rec.path);
      shell.showItemInFolder(rec.path);
    },
    slicedOpen: async (id) => {
      const rec = services.sliced.get(id);
      if (!rec) throw new Error('切片记录不存在或已被移除');
      if (!fs.existsSync(rec.path)) throw new Error('文件不存在：' + rec.path);
      const err = await shell.openPath(rec.path);
      if (err) throw new Error('打开切片文件失败：' + err);
      return { ok: true, path: rec.path };
    },
    slicedSendToPrinter: (payload) => services.slicedSendToPrinter(payload || {}),

    // ---------------- 3D 打印农场 ----------------
    farmPresets: () => services.farm.listPresets(),
    farmPresetPickFile: async () => {
      const r = await dialog.showOpenDialog(getWindow(), {
        title: '选择已切片的 G-code 或 .gcode.3mf 文件以提取预设',
        properties: ['openFile'],
        filters: [
          { name: '已切片文件 (*.gcode.3mf, *.gcode)', extensions: ['3mf', 'gcode', 'gco', 'g'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      return r.canceled ? null : (r.filePaths[0] || null);
    },
    farmPresetInspect: (filePath) => services.farm.inspectPresetSource(filePath),
    farmPresetImport: (payload) => services.farm.importPreset(payload || {}),
    farmPresetRename: (id, name, note) => services.farm.renamePreset(id, name, note),
    farmPresetRemove: (id) => services.farm.removePreset(id),
    farmSliceStart: (payload) => services.farm.startBatchSlice(payload || {}),
    farmSliceCancel: (jobId) => services.farm.cancelJob(jobId),
    farmJobs: () => services.farm.listJobs(),
    farmOutputs: () => services.farm.listOutputs(),
    farmOutputRemove: (id, opts) => services.farm.removeOutput(id, opts || {}),
    farmOutputReveal: (id) => {
      const rec = services.farm.getOutput(id);
      if (!rec) throw new Error('切片成品记录不存在');
      if (!rec.path || !fs.existsSync(rec.path)) throw new Error('文件不存在：' + (rec.path || ''));
      shell.showItemInFolder(rec.path);
    },
    farmDispatchBatch: (payload) => services.farm.dispatchBatch(payload || {}),
    farmQueue: () => services.farm.listQueue(),
    farmQueueNext: (printerId) => services.farm.startNextInQueue(printerId),
    farmQueueRemove: (queueId) => services.farm.removeFromQueue(queueId),

    // ---------------- 缩略图 ----------------
    thumbRegenerate: (ids, force) => services.thumbRegenerate(ids, force),
    thumbStats: () => services.thumbs.stats(),
    thumbPrune: () => services.thumbs.prune(),

    // ---------------- 切片软件 ----------------
    slicers: () => services.slicer.list(),
    slicerDetect: () => services.slicer.detect(),
    slicerAdd: (p) => services.slicer.add(p),
    slicerUpdate: (id, p) => services.slicer.update(id, p),
    slicerRemove: (id) => services.slicer.remove(id),
    slicerSetDefault: (id) => services.slicer.setDefault(id),
    slicerValidate: (p) => services.slicer.validate(p),
    slicerOpen: (ids, second) => {
      const opts = typeof second === 'string'
        ? { slicerId: second }
        : (second && typeof second === 'object' ? second : {});
      return services.slicer.open(ids, opts);
    },

    // ---------------- 快造 U1 转换 ----------------
    u1Status: () => services.u1Status(),
    u1Convert: (id, opts) => services.u1Convert(id, opts || {}),
    u1Cancel: () => services.u1Cancel(),
    u1ClearCache: (days) => services.u1ClearCache(days),
    u1PresetsInvalidate: () => services.u1PresetsInvalidate(),
    u1OpenCache: async () => {
      const dir = services.u1.ensureCacheDir();
      const err = await shell.openPath(dir);
      if (err) throw new Error('打开转换缓存目录失败：' + err);
      return dir;
    },
    /** which: 'bambu' = 原文件直接开；'snapmaker' = 先转换再开产物 */
    openWith: (ids, which) => services.openWith(ids, which),

    // ---------------- 打印机管理 ----------------
    printersList: () => services.printersList(),
    printersSnapshot: () => services.printersSnapshot(),
    printerAdd: (cfg) => services.printerAdd(cfg),
    printerUpdate: (id, patch) => services.printerUpdate(id, patch),
    printerRemove: (id) => services.printerRemove(id),
    printersReorder: (ids) => services.printersReorder(ids),
    printerTest: (id) => services.printerTest(id),
    printerAction: (id, cmd) => services.printerAction(id, cmd),
    printerSetTemp: (id, temps) => services.printerSetTemp(id, temps),
    printerSetSpeed: (id, pct) => services.printerSetSpeed(id, pct),
    printerSetFan: (id, pct) => services.printerSetFan(id, pct),
    printerSetLight: (id, on) => services.printerSetLight(id, on),
    printerMotion: (id, opts) => services.printerMotion(id, opts),
    printerEmergencyStop: (id) => services.printerEmergencyStop(id),
    printerFiles: (id, limit) => services.printerFiles(id, limit),
    printerStartFile: (id, fileName) => services.printerStartFile(id, fileName),
    printerKlipperAction: (id, opts) => services.printerKlipperAction(id, opts),
    printerProbeScreen: (id, force) => services.printerProbeScreen(id, force),
    printerSendJob: (id, filePath, opts) => services.printerSendJob(id, filePath, opts),
    printerPickFile: async () => {
      const opts = {
        title: '选择要发送到打印机的切片文件',
        filters: [{ name: '切片文件', extensions: ['gcode', 'gco', '3mf'] }],
        properties: ['openFile'],
      };
      const w = win();
      const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) ? r.filePaths[0] : null;
    },

    /**
     * 机内摄像头单帧。
     *   · 用户填了 cameraUrl → 任何机型都走 HTTP（快照 / MJPEG）
     *   · 拓竹 A1/P1 → TCP 6000 帧流
     *   · 快造 U1 → Moonraker webcam，或 camera/monitor.jpg 快照
     */
    cameraFrame: async (id) => {
      const p = services.printers.get(id);
      if (!p) return { ok: false, error: '设备不存在' };
      // 用户显式填的 cameraUrl 优先；协议发现的地址失败或为 WebRTC/非图片流时自动兜底到 takeCamShot
      if (p.cameraUrl) {
        if (camera.isNonImageStreamUrl && camera.isNonImageStreamUrl(p.cameraUrl)) {
          return { ok: false, error: '当前摄像头地址是 WebRTC/RTSP/HLS 流，请改为 HTTP 快照或 MJPEG 地址' };
        }
        const r = await camera.httpFrame(p.cameraUrl);
        if (!r.ok) return { ok: false, error: r.error || '取摄像头画面失败' };
        return { ok: true, base64: r.frames[0].toString('base64'), staleSec: 0, source: 'url', static: false, notice: '' };
      }
      const st = services.printers.snapshot().find((s) => s.id === id);
      const rawAutoUrl = (st && st.camera && (st.camera.snapshotUrl || st.camera.streamUrl)) || '';
      const autoCamUrl = (rawAutoUrl && !(camera.isNonImageStreamUrl && camera.isNonImageStreamUrl(rawAutoUrl)))
        ? rawAutoUrl
        : '';
      if (autoCamUrl) {
        const r = await camera.httpFrame(autoCamUrl);
        if (r.ok) {
          return { ok: true, base64: r.frames[0].toString('base64'), staleSec: 0, source: 'url', static: false, notice: '' };
        }
      }
      try {
        if (p.kind === 'bambu') {
          const tryRtsp = async () => {
            const g2 = go2rtc.findGo2rtc();
            if (g2.available) {
              const probe = await go2rtc.probeTcpPort(p.ip, p.rtspPort || 322, 2500);
              if (!probe.ok) {
                return {
                  ok: false,
                  rtsp: true,
                  error: '无法连接打印机 RTSPS 322 端口（请确认已开启局域网模式 / 开发者模式，且无公司 Wi-Fi 隔离）',
                };
              }
              const s = await go2rtc.ensureStream({
                id: p.id,
                host: p.ip,
                accessCode: p.accessCode,
                port: p.rtspPort || 322,
              });
              if (s.ok) return { ok: true, mode: 'go2rtc', source: 'bambu-go2rtc', stream: s };
              return { ok: false, rtsp: true, error: s.error || 'go2rtc 启动失败' };
            }
            const ff = ffmpeg.findFfmpeg();
            if (!ff.available) {
              return {
                ok: false,
                needGo2rtc: true,
                needFfmpeg: true,
                rtsp: true,
                error: '该拓竹机型（H2D / X1 / X2D 等）使用 RTSPS 322 视频流，推荐下载 go2rtc 流畅播放器（约 5 MB）',
              };
            }
            const r = await cameraRtsp.rtspLiveFrame({
              host: p.ip,
              accessCode: p.accessCode,
              port: p.rtspPort || 322,
              ffmpegPath: ff.path,
            });
            if (!r.ok) return { ok: false, needGo2rtc: true, error: r.error || 'RTSPS 取画面失败', rtsp: true };
            return {
              ok: true,
              base64: r.frame.toString('base64'),
              staleSec: 0,
              source: 'bambu-rtsp',
              static: false,
              cached: !!r.cached,
              notice: '',
            };
          };

          if (ffmpeg.isRtspBambuModel(p)) {
            return await tryRtsp();
          }
          const r6000 = await camera.liveFrame({ host: p.ip, accessCode: p.accessCode, port: p.cameraPort });
          if (r6000.ok) {
            return {
              ok: true,
              base64: r6000.frame.toString('base64'),
              staleSec: 0,
              source: 'bambu-live',
              static: false,
              cached: !!r6000.cached,
              notice: '',
            };
          }
          const errMsg = String(r6000.error || '');
          // 6000 端口未开放或等待超时（H2D/X1 常见），自动回退检测 RTSPS 322 通道
          if (/未开放|ECONNREFUSED|超时|不支持/i.test(errMsg)) {
            const rtspRes = await tryRtsp();
            if (rtspRes.ok || rtspRes.needGo2rtc || rtspRes.needFfmpeg) return rtspRes;
            return { ok: false, error: rtspRes.error || errMsg || '取画面失败' };
          }
          return { ok: false, error: errMsg || '取画面失败' };
        }
        const shot = await takeCamShot(p);
        return {
          ok: true,
          base64: shot.buf.toString('base64'),
          staleSec: shot.staleSec || 0,
          source: shot.source || '',
          static: !!shot.static,
          cached: !!shot.cached,
          notice: shot.notice || '',
        };
      } catch (e) {
        return { ok: false, error: (e && e.message) || '取摄像头画面失败' };
      }
    },

    ffmpegStatus: () => ({ ...ffmpeg.findFfmpeg(), downloading: ffmpeg.isDownloading() }),
    ffmpegDownload: () => ffmpeg.downloadFfmpeg({
      onProgress: (p) => {
        const w = win();
        if (w && !w.isDestroyed()) {
          try { w.webContents.send('ffmpeg:progress', p); } catch (_) {}
        }
      },
    }),

    go2rtcStatus: () => ({ ...go2rtc.findGo2rtc(), downloading: go2rtc.isDownloading() }),
    go2rtcDownload: () => go2rtc.downloadGo2rtc({
      onProgress: (p) => {
        const w = win();
        if (w && !w.isDestroyed()) {
          try { w.webContents.send('go2rtc:progress', p); } catch (_) {}
        }
      },
    }),
    go2rtcStream: async (id) => {
      const p = services.printers.get(id);
      if (!p) return { ok: false, error: '设备不存在' };
      const customRtsp = p.cameraUrl && /^rtsps?:\/\//i.test(p.cameraUrl) ? p.cameraUrl : '';
      if (!customRtsp && p.kind !== 'bambu') {
        return { ok: false, error: '当前设备不是 RTSPS 摄像头机型' };
      }
      if (!customRtsp) {
        const probe = await go2rtc.probeTcpPort(p.ip, p.rtspPort || 322, 2500);
        if (!probe.ok) {
          return {
            ok: false,
            error: '无法连接打印机 RTSPS 322 端口（请确认已开启局域网模式 / 开发者模式，且无公司 Wi-Fi 隔离）',
          };
        }
      }
      return go2rtc.ensureStream({
        id: p.id,
        host: p.ip,
        accessCode: p.accessCode,
        port: p.rtspPort || 322,
        rtspUrl: customRtsp,
      });
    },

    printersDiscover: (opts) => services.printersDiscover(opts),
    cameraSnapshotSave: async ({ dataUrl, name } = {}) => {
      const m = String(dataUrl || '').match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/i);
      if (!m) throw new Error('当前没有可保存的摄像头画面');
      const ext = m[1].toLowerCase() === 'png' ? 'png' : 'jpg';
      const safeName = String(name || 'printer-cam').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 60) || 'printer-cam';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const defaultDir = (() => {
        try { return app.getPath('pictures'); } catch (_) {
          try { return app.getPath('downloads'); } catch (_) { return process.cwd(); }
        }
      })();
      const opts = {
        title: '保存摄像头快照',
        defaultPath: path.join(defaultDir, `${safeName}-${stamp}.${ext}`),
        filters: [{ name: '图片文件', extensions: [ext] }],
      };
      const w = win();
      const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
      if (!r || r.canceled || !r.filePath) return { canceled: true };
      fs.writeFileSync(r.filePath, Buffer.from(m[2], 'base64'));
      return { ok: true, filePath: r.filePath };
    },

    // ---------------- 打印监控（docs/09 A.14） ----------------
    monitorHistory: (id, limit) => services.monitorHistory(id, limit),
    monitorChart: (id, sessionId) => services.monitorChart(id, sessionId),
    monitorLatest: (id) => services.monitorLatest(id),
    monitorStatus: () => services.monitorStatus(),
    monitorClear: (id) => services.monitorClear(id),
    /** 设置页「发一条测试通知」：走和真实通知完全相同的出口 */
    notifyTest: () => services.notifyTest(),

    // ---------------- 13 · 耗材库 / 打印回执 / 成本账本 ----------------
    filamentsList: () => services.filamentsList(),
    // D · 库存
    stockOverview: () => services.stockOverview(),
    stockStatus: (filamentId) => services.stockStatus(filamentId),
    stockLog: (limit) => services.stockLog(limit),
    stockAdjust: (payload) => services.stockAdjust(payload || {}),
    stockUndo: (id) => services.stockUndo(id),
    stockLowList: () => services.stockLowList(),
    stockShoppingList: () => services.stockShoppingList(),
    stockShoppingCsv: () => services.stockShoppingCsv(),
    filamentCreate: (data) => services.filamentCreate(data || {}),
    filamentUpdate: (id, patch) => services.filamentUpdate(id, patch || {}),
    filamentRemove: (id) => services.filamentRemove(id),
    filamentSetDefault: (id) => services.filamentSetDefault(id),
    filamentPickImage: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择耗材图片',
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg'] }],
        properties: ['openFile'],
      });
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) ? r.filePaths[0] : null;
    },
    filamentSetImage: (id, filePath) => services.filamentSetImage(id, filePath),
    filamentReadImage: (filePath) => services.filamentReadImage(filePath),
    filamentSetImageData: (id, dataUrl) => services.filamentSetImageData(id, dataUrl),
    filamentsOpenDir: async () => {
      const dir = cpaths.getFilamentImagesDir();
      cpaths.ensureDirs();
      const err = await shell.openPath(dir);
      if (err) throw new Error('打开耗材图片目录失败：' + err);
      return dir;
    },
    modelCost: (id) => services.modelCost(id),
    modelPlateThumbs: (id) => services.modelPlateThumbs(id),
    modelsCosts: () => services.modelsCosts(),
    modelSetFilaments: (id, links, weightG) => services.modelSetFilaments(id, links, weightG),
    receiptsList: (limit) => services.receiptsList(limit),
    receiptsWithModels: (limit) => services.receiptsWithModels(limit),
    receiptsClear: () => services.receiptsClear(),
    receiptsDelete: (ids) => services.receiptsDelete(ids),
    receiptsUpdate: (id, patch) => services.receiptsUpdate(id, patch || {}),
    receiptsLinkModel: (id, modelId) => services.receiptsLinkModel(id, modelId),
    receiptsAutoLink: () => services.receiptsAutoLink(),

    // 拓竹云账号
    bambuCloudStatus: () => services.bambuCloudStatus(),
    bambuCloudLogin: (o) => services.bambuCloudLogin(o || {}),
    bambuCloudLoginCode: (o) => services.bambuCloudLoginCode(o || {}),
    bambuCloudLogout: () => services.bambuCloudLogout(),
    bambuCloudSync: () => services.bambuCloudSync(),

    // ---------------- 快造预设保护 ----------------
    u1PresetHealth: () => services.u1PresetHealth(),
    u1PresetSnapshot: () => services.u1PresetSnapshot(),
    u1PresetRestore: (id) => services.u1PresetRestore(id),
    u1OpenPresetBackups: async () => {
      const dir = services.presetguard.backupRoot();
      fs.mkdirSync(dir, { recursive: true });
      const err = await shell.openPath(dir);
      if (err) throw new Error('打开预设备份目录失败：' + err);
      return dir;
    },

    // ---------------- .3mf 文件关联 ----------------
    fileAssocReport: () => services.fileAssocReport(),
    fileAssocOpenSettings: () => services.fileAssocOpenSettings(),
    fileAssocRepair: (target) => services.fileAssocRepair(target),

    // ---------------- 设置 ----------------
    settings: () => store().getSettings(),
    settingsUpdate: (patch) => store().updateSettings(patch),

    // ---------------- 软件更新 ----------------
    updateCheck: () => services.updateCheck(),
    updateDownload: () => services.updateDownload(),
    updateInstall: async () => {
      const r = await services.updateInstall();
      // 助手已经在等这个 PID；给 IPC 响应/渲染层提示留一点时间再退出。
      if (r && r.ok) setTimeout(() => { try { app.quit(); } catch (_) {} }, 1200);
      return r;
    },
    // 内置下载太慢时的替代路径：用户自己用浏览器/下载器下好的安装包，选进来直接装
    updatePickLocal: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择已下载的 PrintShelf 安装包',
        properties: ['openFile'],
        filters: [{ name: '安装包', extensions: ['exe'] }],
      });
      const file = (r && !r.canceled && r.filePaths && r.filePaths[0]) || null;
      if (!file) return { ok: false, canceled: true };
      const info = await services.updateUseLocalInstaller(file);
      return { ok: true, file, info };
    },
    updateUseLocalInstaller: (p) => services.updateUseLocalInstaller(p),
    // 绿色版/免安装用户也能一键放一个桌面快捷方式
    createDesktopShortcut: () => services.createDesktopShortcut(),

    // ---------------- 系统对话框 ----------------
    pickFolder: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择要监控的模型文件夹',
        properties: ['openDirectory'],
      });
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) || null;
    },
    pickExe: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择切片软件可执行文件',
        properties: ['openFile'],
        filters: [{ name: '可执行程序', extensions: ['exe', 'bat', 'cmd', 'com'] }],
      });
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) || null;
    },
    pickJson: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择要导入的 PrintShelf 索引文件',
        properties: ['openFile'],
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) || null;
    },
    saveJson: async (defaultName) => {
      const r = await dialog.showSaveDialog(win(), {
        title: '导出本地索引',
        defaultPath: path.join(require('os').homedir(), 'Desktop', defaultName || 'printshelf-export.json'),
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      return (r && !r.canceled && r.filePath) || null;
    },

    // ---------------- 数据管理 ----------------
    backups: () => store().listBackups(),
    backup: () => store().backup('manual'),
    restore: (name) => store().restoreBackup(name),
    exportData: (p) => {
      if (!p) throw new Error('未指定导出路径');
      return lib().exportJson(p);
    },
    importData: async (p, merge = true) => {
      if (!p || !fs.existsSync(p)) throw new Error('导入文件不存在：' + (p || '未指定'));
      snap(Object.keys(store().getLibrary().models || {}));
      const r = await lib().importJson(p, merge !== false);
      services.emitToRenderer('lib:changed', { reason: 'import' });
      return r;
    },

    // ---------------- 创意工坊 ----------------
    workshopList: (opts) => services.workshopList(opts || {}),
    workshopCreate: (data) => services.workshopCreate(data || {}),
    workshopUpdate: (id, patch) => services.workshopUpdate(id, patch || {}),
    workshopRemove: (id) => services.workshopRemove(id),
    workshopPickImage: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择卡片封面图片',
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        properties: ['openFile'],
      });
      if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return null;
      return services.workshopSaveImageFromFile(r.filePaths[0]);
    },
    workshopSaveImageData: (dataUrl) => services.workshopSaveImageData(dataUrl),
    workshopPick3mf: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '选择 3MF 模型文件',
        filters: [{ name: '3MF 模型', extensions: ['3mf'] }],
        properties: ['openFile'],
      });
      return (r && !r.canceled && r.filePaths && r.filePaths[0]) || null;
    },
    workshopInspect3mf: (filePath) => services.workshopInspect3mf(filePath),
    workshopImportBenchmark: (filePath) => services.workshopImportBenchmark(filePath),
    workshopOpenBenchmark: (id) => services.workshopOpenBenchmark(id),
    workshopImportToFilaments: (id) => services.workshopImportToFilaments(id),
    workshopExportPresetJson: async (id) => {
      const exp = services.workshopExportPresetJson(id);
      const r = await dialog.showSaveDialog(win(), {
        title: '导出切片软件工艺预设 JSON',
        defaultPath: path.join(require('os').homedir(), 'Desktop', exp.fileName),
        filters: [{ name: '切片预设 JSON', extensions: ['json'] }],
      });
      if (!r || r.canceled || !r.filePath) return { canceled: true };
      fs.writeFileSync(r.filePath, exp.content, 'utf8');
      return { ok: true, path: r.filePath };
    },
    workshopApplyPresetTo3mf: (id, src3mfPath, opts) => services.workshopApplyPresetTo3mf(id, src3mfPath, {
      openAfter: !!(opts && opts.openAfter),
    }),
    workshopApplyFilamentTo3mf: (id, src3mfPath, opts) => services.workshopApplyFilamentTo3mf(id, src3mfPath, {
      slotScope: (opts && opts.slotScope === 'all') ? 'all' : 'first',
      openAfter: !!(opts && opts.openAfter),
    }),
    workshopListSlicerFilaments: () => services.workshopListSlicerFilaments(),
    workshopExportPackage: async (id) => {
      const card = services.workshop.get(id);
      const base = U.safeFileName((card && card.name) || 'workshop-card');
      const r = await dialog.showSaveDialog(win(), {
        title: '导出打印工坊分享包',
        defaultPath: path.join(require('os').homedir(), 'Desktop', base + '.pscard.zip'),
        filters: [{ name: 'PrintShelf 卡片分享包', extensions: ['zip'] }],
      });
      if (!r || r.canceled || !r.filePath) return { canceled: true };
      return services.workshopExportPackage(id, r.filePath);
    },
    workshopImportPackage: async () => {
      const r = await dialog.showOpenDialog(win(), {
        title: '导入打印工坊分享包 (.pscard.zip)',
        filters: [{ name: 'PrintShelf 卡片分享包', extensions: ['zip'] }],
        properties: ['openFile'],
      });
      if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return null;
      return services.workshopImportPackage(r.filePaths[0]);
    },
    workshopSetProfile: (nickname) => services.workshopSetProfile(nickname),
    workshopCloudConfig: (patch) => services.workshopCloudConfig(patch),
    workshopCloudTest: () => services.workshopCloudTest(),
    workshopCloudList: (opts) => services.workshopCloudList(opts || {}),
    workshopCloudListMine: () => services.workshopCloudListMine(),
    workshopCloudDeleteOwn: (cloudId) => services.workshopCloudDeleteOwn(cloudId),
    workshopCloudPublish: (id) => services.workshopCloudPublish(id),
    workshopCloudDownload: (cloudCard) => services.workshopCloudDownload(cloudCard),
    workshopCloudImportById: (cloudId) => services.workshopCloudImportById(cloudId),
    workshopCloudVote: (cloudId, vote) => services.workshopCloudVote(cloudId, vote),
    workshopCloudLike: (cloudId) => services.workshopCloudLike(cloudId),
    workshopCloudReport: (cloudId, reason) => services.workshopCloudReport(cloudId, reason),
    workshopCloudAdminVerify: (secret) => services.workshopCloudAdminVerify(secret),
    workshopCloudAdminManage: (cloudId, action, secret) => services.workshopCloudAdminManage(cloudId, action, secret),
    captureRect: async (rect) => {
      const w = win();
      if (!w || w.isDestroyed() || !w.webContents || typeof w.webContents.capturePage !== 'function') return null;
      const zoom = typeof w.webContents.getZoomFactor === 'function' ? (Number(w.webContents.getZoomFactor()) || 1) : 1;
      const x = Math.max(0, Math.floor((Number(rect && rect.x) || 0) * zoom));
      const y = Math.max(0, Math.floor((Number(rect && rect.y) || 0) * zoom));
      const width = Math.max(1, Math.min(2000, Math.ceil((Number(rect && rect.width) || 0) * zoom)));
      const height = Math.max(1, Math.min(2000, Math.ceil((Number(rect && rect.height) || 0) * zoom)));
      const img = await w.webContents.capturePage({ x, y, width, height });
      if (!img || img.isEmpty()) return null;
      return img.toDataURL();
    },
  };

  const LARGE_DATA_CHANNELS = new Set(['workshopSaveImageData', 'filamentSetImageData', 'cameraSnapshotSave']);

  for (const [name, fn] of Object.entries(handlers)) {
    const channel = 'shelf:' + name;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (_event, ...args) => {
      try {
        // 阶段 B：入口兜底。业务边界（温度、导入字段等）已在 core 里逐项校验，
        // 这里只挡极端输入（几 MB 的字符串 / 上万个元素的数组），避免主进程被拖死。
        const maxStrLen = LARGE_DATA_CHANNELS.has(name) ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
        for (const a of args) {
          if (typeof a === 'string' && a.length > maxStrLen) {
            throw new Error('参数过长，已拒绝：' + name);
          }
          if (Array.isArray(a) && a.length > 20000) {
            throw new Error('一次传入的条目过多，已拒绝：' + name);
          }
        }
        return await fn(...args);
      } catch (e) {
        throw toUserError(e);
      }
    });
  }

  return Object.keys(handlers);
}

module.exports = { registerIpc };
