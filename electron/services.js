'use strict';
/**
 * 主进程服务容器：装配全部 core 模块，统一事件出口，并提供目录/扫描/撤销等聚合能力。
 * core 层完全不知道 Electron 的存在，这里是唯一的粘合层。
 */
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const EventEmitter = require('events');
// shell 只有 Electron 主进程才有；core 层与测试都不依赖它
let shell = null;
let nativeImage = null;
try { shell = require('electron').shell; nativeImage = require('electron').nativeImage; } catch (_) { shell = null; nativeImage = null; }

const Store = require('../src/core/store');
const LibraryService = require('../src/core/library');
const ThumbnailService = require('../src/core/thumbs');
const Scanner = require('../src/core/scanner');
const SlicedService = require('../src/core/sliced');
const { FarmService } = require('../src/core/farm');
const SlicerService = require('../src/core/slicer');
const FolderWatcher = require('../src/core/watcher');
const cpaths = require('../src/core/paths');
const U = require('../src/core/utils');
const OrcaPresets = require('../src/core/orcapresets');
const { BambuCloud } = require('../src/core/bambucloud');
const PresetGuard = require('../src/core/presetguard');
const PrinterService = require('../src/core/printers');
const { PrinterMonitor, buildChartModel } = require('../src/core/monitor');
const U1Converter = require('../src/core/u1convert');
const CrealityConverter = require('../src/core/creality-convert');
const { FilamentService, sniffImageExt } = require('../src/core/filaments');
const { WorkshopService, TEST_TYPES, FILAMENT_TYPES, PRESET_TAGS } = require('../src/core/workshop');
const { WorkshopCloudClient } = require('../src/core/workshop-cloud');
const { listParamCatalog } = require('../src/core/preset-extract');
const { ReceiptService, matchModel, matchModelFuzzy } = require('../src/core/receipts');
const { classifyError } = require('../src/core/error-catalog');
const cost = require('../src/core/cost');
const quarantine = require('../src/core/quarantine');
const merge = require('../src/core/merge');
const { ShapeIndex } = require('../src/core/shapeprint');
const thumbprint = require('../src/core/thumbprint');
const { Stock } = require('../src/core/stock');
const { parseNL } = require('../src/core/nlquery');
const { ImageHashIndex, dhashFromGray, grayFromBitmap } = require('../src/core/imghash');
const { buildWeekly } = require('../src/core/report');
const { Achievements } = require('../src/core/achievements');
const passport = require('../src/core/passport');
const { parse3mf, readPlateThumbnails } = require('../src/core/model3mf');
const duplicates = require('../src/core/duplicates');
const { Updater } = require('../src/core/updater');
const pkg = require('../package.json');

class Services extends EventEmitter {
  constructor() {
    super();
    this.initialized = false;
    this._undoStack = [];
    this._scanning = false;
    // 模型优化引擎：纯 Node，可独立于窗口生命周期使用
    this._autoWatch = true;
    this._bgStarted = false;
    // 软件内更新：只查固定 GitHub 仓库；下载/校验/覆盖安装的细节都在 core/updater.js
    const updaterOptions = {
      currentVersion: pkg.version,
      cacheDir: path.join(require('os').tmpdir(), 'PrintShelf-update'),
    };
    // 走 Chromium 网络栈：自动继承系统代理 / VPN 系统代理设置，
    // 纯 Node fetch 是直连，开了代理也照样慢甚至连不上。
    try {
      const { net } = require('electron');
      if (net && typeof net.fetch === 'function') updaterOptions.fetchImpl = (url, opts) => net.fetch(url, opts);
    } catch (_) { /* 非 Electron 环境（单测）用全局 fetch */ }
    // 仅本地 UI 走查用：普通启动/打包版不会读这两个变量。
    if (process.env.PRINTSHELF_UPDATE_TEST === '1') {
      if (process.env.PRINTSHELF_UPDATE_API) updaterOptions.apiBase = process.env.PRINTSHELF_UPDATE_API;
      if (process.env.PRINTSHELF_UPDATE_VERSION) updaterOptions.currentVersion = process.env.PRINTSHELF_UPDATE_VERSION;
      if (process.env.PRINTSHELF_UPDATE_INSTALLABLE === '1') updaterOptions.isInstalled = () => true;
    }
    this.updater = new Updater(updaterOptions);
    this.updater.on('progress', (p) => this.emitToRenderer('update:progress', p));
  }

  /** 主进程 → 渲染层的统一事件出口 */
  emitToRenderer(channel, payload) { this.emit('event', channel, payload); }

  async init({ autoWatch = true, onStage = null, systemLocale = 'zh-CN' } = {}) {
    if (this.initialized) return this;
    const stage = (name, percent) => { if (typeof onStage === 'function') onStage(name, percent); };
    cpaths.ensureDirs();

    stage('dirs', 15);
    this.store = new Store({ systemLocale });
    await this.store.init();
    stage('store', 34);
    this.library = new LibraryService({ store: this.store });
    // 27 · 切片模型：独立数据文件，不写入 library.json，避免污染模型库统计
    this.sliced = new SlicedService();
    await this.sliced.init();
    this.sliced.on('progress', (p) => this.emitToRenderer('sliced:progress', p));
    this.sliced.on('changed', (p) => this.emitToRenderer('sliced:changed', p));
    // 旧版本把 .gcode.3mf 当普通 3MF 扫进了模型库。启动时先补迁到切片索引，
    // 再从模型库移除；源文件只读、不复制、不删除。
    try {
      this._gcodeMigration = await this.migrateGcodeFromLibrary();
    } catch (e) {
      this._gcodeMigration = { error: (e && e.message) || String(e) };
    }
    // 旧切片记录没有切片软件标识时补解析一次，卡片才能显示 Bambu / Orca 等 logo。
    try {
      this._slicerRefresh = await this.sliced.refreshSlicerInfo();
    } catch (e) {
      this._slicerRefresh = { error: (e && e.message) || String(e) };
    }
    // I · 成就：独立文件，首次解锁写盘
    this.achievements = new Achievements(path.join(cpaths.getDataDir(), 'achievements.json'));
    // 耗材库 / 回执：独立文件，不进 library 备份机制（用户 2026-11-16 确认）
    this.filaments = new FilamentService({
      language: (this.store.getSettings().ui || {}).language,
    });
    await this.filaments.init();
    // 创意工坊：独立数据与附件目录，不污染 library.json
    this.workshop = new WorkshopService({ filaments: this.filaments });
    await this.workshop.init();
    let workshopFetch = null;
    try {
      const { net } = require('electron');
      if (net && typeof net.fetch === 'function') workshopFetch = (url, opts) => net.fetch(url, opts);
    } catch (_) { /* 单测用全局 fetch */ }
    const flattenWhiteForJpeg = (img) => {
      try {
        const sz = img.getSize();
        const raw = img.toBitmap(); // BGRA (Electron Windows/macOS/Linux nativeImage bitmap)
        if (!raw || raw.length !== sz.width * sz.height * 4) return img;
        const out = Buffer.from(raw);
        for (let i = 0; i < out.length; i += 4) {
          const a = out[i + 3];
          if (a < 255) {
            // nativeImage bitmap 是预乘 alpha（BGRA），与纯白 (255,255,255) 合成：c_out = c_premul + (255 - a)
            const inv = 255 - a;
            out[i] = Math.min(255, out[i] + inv);
            out[i + 1] = Math.min(255, out[i + 1] + inv);
            out[i + 2] = Math.min(255, out[i + 2] + inv);
            out[i + 3] = 255;
          }
        }
        return nativeImage.createFromBitmap(out, { width: sz.width, height: sz.height });
      } catch (_) {
        return img;
      }
    };
    const compressImage = (buf) => {
      if (!nativeImage || !buf || !buf.length) return null;
      try {
        const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
        const isWebp = buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
          && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
        let img = nativeImage.createFromBuffer(buf);
        if (!img || img.isEmpty()) return null;
        const sz = img.getSize();
        const maxSide = 1280;
        const resized = sz.width > maxSide || sz.height > maxSide;
        if (resized) {
          const scale = maxSide / Math.max(sz.width, sz.height);
          img = img.resize({
            width: Math.max(1, Math.round(sz.width * scale)),
            height: Math.max(1, Math.round(sz.height * scale)),
            quality: 'good',
          });
        }
        // 3MF 缩略图通常是透明底 PNG/WebP：只要 ≤ 900KB 就保留原透明格式，绝不转黑底 JPEG
        if (isWebp && !resized && buf.length <= 900 * 1024) return null;
        if (isPng) {
          if (!resized && buf.length <= 900 * 1024) return null;
          const png = img.toPNG();
          if (png.length <= 900 * 1024) return { buf: png, ext: '.png', mime: 'image/png' };
          img = flattenWhiteForJpeg(img);
        } else if (isWebp) {
          img = flattenWhiteForJpeg(img);
        }
        let jpg = img.toJPEG(82);
        if (jpg.length > 700 * 1024) {
          const cur = img.getSize();
          if (Math.max(cur.width, cur.height) > 960) {
            const sc = 960 / Math.max(cur.width, cur.height);
            img = img.resize({
              width: Math.max(1, Math.round(cur.width * sc)),
              height: Math.max(1, Math.round(cur.height * sc)),
              quality: 'good',
            });
          }
          jpg = img.toJPEG(68);
        }
        if (!isPng && !isWebp && buf.length <= 350 * 1024 && buf.length <= jpg.length) return null;
        return { buf: jpg, ext: '.jpg', mime: 'image/jpeg' };
      } catch (_) {
        return null;
      }
    };
    this.workshopCloud = new WorkshopCloudClient({
      getConfig: () => ((this.store.getSettings() || {}).workshop || {}),
      fetchImpl: workshopFetch,
      compressImage,
    });
    // D · 耗材库存：字段在 filaments.json，流水单独存 stock-log.json
    this.stock = new Stock({
      filaments: this.filaments,
      file: path.join(cpaths.getDataDir(), 'stock-log.json'),
    });
    this.receipts = new ReceiptService();
    await this.receipts.init();
    stage('data', 48);
    this.thumbs = new ThumbnailService({ store: this.store });
    // G · 以图搜图：缩略图 dHash 索引（独立文件）
    this.imgIndex = new ImageHashIndex(path.join(cpaths.getDataDir(), 'img-hash.json'));
    this._imgRunning = false;
    this._imgStop = false;
    // A：几何指纹索引（独立文件，不进 library.json），扫描结束后顺手重算「同款变体」
    this.shapeIndex = new ShapeIndex(path.join(cpaths.getDataDir(), 'shapeprints.json'));
    this._shapeRunning = false;
    this._shapeStop = false;
    this._shapeTimer = null;
    // 缩略图解码失败的 id：状态里单独计数，别让「待检查」永远不归零、页面一直轮询
    this._thumbFailed = new Set();
    // 同款变体用的缩略图**字节**指纹（不是 dHash）：{ id: { file, sig } }
    this._thumbSigs = new Map();
    this.scanner = new Scanner({ store: this.store, thumbs: this.thumbs, shapeIndex: this.shapeIndex });
    this.slicer = new SlicerService({ store: this.store });
    // 快造 U1 转换：预设解析 + 转换编排（转换本身跑在 worker 线程里）
    this.orcapresets = new OrcaPresets({ store: this.store });
    this.presetguard = new PresetGuard({ store: this.store, presets: this.orcapresets });
    this.u1 = new U1Converter({ store: this.store, presets: this.orcapresets });
    this.creality = new CrealityConverter({ store: this.store });
    // 拓竹云：账号登录（换 token）+ 绑定设备列表。token 存 settings.bambuCloud，密码不落盘。
    this.bambuCloud = new BambuCloud({ store: this.store });
    // 打印机管理：快造走 Moonraker 轮询、拓竹走 MQTT 长连接（局域网优先，云端兜底），统一成一套状态
    this.printers = new PrinterService({ store: this.store, cloud: this.bambuCloud });
    this.printers.on('update', (p) => this.emitToRenderer('printers:update', p));
    this.printers.on('changed', (c) => this.emitToRenderer('printers:changed', c));
    // 3D 打印农场：预设提取 / 无头批量切片 / 成品库 / 批量派单队列
    this.farm = new FarmService({
      store: this.store,
      library: this.library,
      slicer: this.slicer,
      printers: this.printers,
      sendJob: (printerId, filePath, opts) => this.printerSendJob(printerId, filePath, opts),
    });
    await this.farm.init();
    this.farm.on('event', (ev) => this.emitToRenderer('farm:event', ev));
    // 打印监控：同一份状态推送顺手做曲线采样与「完成/异常」判定。
    // 系统通知不在这里发（core 不碰 Electron），统一走 'printers:notify' 事件出口，
    // main.js 订阅后决定要不要弹系统通知。
    this.monitor = new PrinterMonitor({ store: this.store, printers: this.printers });
    this.monitor.on('notify', (n) => this.emitToRenderer('printers:notify', n));
    // 打印回执：终态落盘 +（用户确认）成功时自动把匹配到的模型标为已打印
    this.monitor.on('job', (j) => { this._onPrintJob(j).catch(() => {}); });
    this.monitor.start();
    this.watcher = new FolderWatcher({
      store: this.store,
      scanner: this.scanner,
      onChanged: (type, p) => this.emitToRenderer('watcher:changed', { type, path: p }),
    });

    // ---- 事件桥接 ----
    this.scanner.on('progress', (p) => this.emitToRenderer('scan:progress', p));
    this.scanner.on('done', (report) => {
      this._scanning = false;
      this.emitToRenderer('scan:done', report);
    });
    this.scanner.on('error', (e) => this.emitToRenderer('app:error', {
      message: '扫描出错：' + (e && e.message ? e.message : String(e)),
    }));
    this.scanner.on('error', () => { this._scanning = false; });
    this.scanner.on('done', (report) => {
      // A：新模型或缩略图变了，等扫描收尾后统一重算「同款变体」（读缩略图字节，不用解码图片）。
      // G：以图搜图仍用 dHash，晚一点单独补算，避免和变体检查抢 CPU。
      if (report && (report.added || report.updated)) {
        if (this.shapeEnabled()) setTimeout(() => { this.shapeRun({ force: !!report.updated }); }, 8000);
        setTimeout(() => { this.imgHashRun({ force: !!report.updated }).catch(() => {}); }, 16000);
      }
    });
    this.store.on('change', (p) => this.emitToRenderer('lib:changed', p || { reason: 'update' }));
    this.store.on('settings', () => { /* 设置由设置页自行重取，避免整库刷新 */ });
    this.store.on('error', (e) => this.emitToRenderer('app:toast', {
      type: 'warn', message: (e && e.message) || '本地数据写入异常',
    }));

    // 模型优化：主进程 → 渲染层的进度/日志/完成/失败事件
    // 快造 U1 转换：进度 / 日志
    this.u1.on('progress', (p) => this.emitToRenderer('u1:progress', p));
    this.u1.on('log', (p) => this.emitToRenderer('u1:log', p));
    this.u1.on('cancelled', () => this.emitToRenderer('u1:cancelled', {}));

    // 切片软件打开成功后记录"最近使用"
    this.slicer.on('opened', async ({ ids } = {}) => {
      for (const id of ids || []) {
        try { await this.library.markOpened(id); } catch (_) { /* 忽略单条 */ }
      }
    });

    // 目录监视不进启动关键路径：chokidar 的初始递归扫描在机械盘 / 网络盘上可能很慢。
    // 这里只记下意图，由 main.js 在首屏画完后调用 startBackground()。
    this._autoWatch = !!autoWatch;
    // 迁移：旧版本写的是「几何指纹」分组（var:*），先清掉，等缩略图检查重算，
    // 否则用户打开同款变体会先看到上一版的误报。
    try {
      const old = Object.values((this.store.getLibrary() || {}).models || {})
        .some((r) => r && String(r.variantGroup || '').startsWith('var:'));
      if (old) {
        await this.store.updateLibrary((lib) => {
          for (const r of Object.values((lib && lib.models) || {})) {
            if (r && String(r.variantGroup || '').startsWith('var:')) {
              r.variantGroup = null;
              r.variantRole = null;
              r.variantScore = null;
              r.variantScale = null;
            }
          }
        }, 'variants-migrate');
      }
    } catch (_) { /* 迁移失败不影响启动，后续重算会覆盖 */ }
    stage('services', 64);

    this.initialized = true;
    // 首屏画完后再算，别和窗口创建抢时间；设置里关掉后台任务就不自动跑（手动按钮仍可用）。
    if (this.shapeEnabled()) this.scheduleShapeRun(1200);
    return this;
  }

  /**
   * 首屏画完后再启动目录监视。幂等：重复调用只会真正执行一次。
   * 用户设置里关掉自动监视时不启动，与原来的行为一致。
   */
  startBackground() {
    if (!this.initialized || this._bgStarted || !this._autoWatch || !this.watcher) return;
    this._bgStarted = true;
    const s = this.store.getSettings();
    if (s && s.scan && s.scan.autoWatch === false) return;
    try { this.watcher.start(); } catch (e) {
      this.emitToRenderer('app:toast', { type: 'warn', message: '目录自动监视启动失败：' + e.message });
    }
  }

  async shutdown() {
    // 先停采样并把队列里的曲线点落盘，再断打印机连接
    try { this._shapeStop = true; } catch (_) { /* 忽略 */ }
    try { if (this._shapeTimer) clearTimeout(this._shapeTimer); } catch (_) { /* 忽略 */ }
    try { if (this.shapeIndex) this.shapeIndex.flush(); } catch (_) { /* 忽略 */ }
    try { if (this.monitor) this.monitor.stop(); } catch (_) { /* 忽略 */ }
    try { if (this.printers) this.printers.stop(); } catch (_) { /* 忽略 */ }
    try { if (this.watcher) await this.watcher.stop(); } catch (_) { /* 忽略 */ }
    try { if (this.scanner) this.scanner.dispose(); } catch (_) { /* 忽略 */ }
    try { if (this.sliced) await this.sliced.flush(); } catch (_) { /* 忽略 */ }
    try { if (this.workshop) await this.workshop.flush(); } catch (_) { /* 忽略 */ }
    try { if (this.store) await this.store.saveLibrary(); } catch (_) { /* 忽略 */ }
  }

  // ---------------- 目录管理 ----------------

  folders() {
    const s = this.store.getSettings();
    const lib = (this.store.getLibrary && this.store.getLibrary()) || {};
    const meta = (lib && lib.scanMeta) || {};
    return (s.folders || []).map((f) => {
      const m = f && f.id ? meta[f.id] : null;
      const last = (m && Number(m.lastScanAt)) || (f && Number(f.lastScanAt)) || null;
      return last && (!f.lastScanAt || last > Number(f.lastScanAt))
        ? { ...f, lastScanAt: last }
        : { ...f };
    });
  }

  /**
   * 列出本机可用盘符（首次启动向导选扫描范围用）。
   * 只用 fs 探测，不依赖 wmic / PowerShell，打包后也能正常跑。
   * @returns {Promise<Array<{letter, path, total, free, system}>>}
   */
  async drivesList() {
    const sysLetter = String(process.env.SystemDrive || 'C:').slice(0, 1).toUpperCase();
    const out = [];
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = letter + ':\\';
      try {
        if (!fs.statSync(root).isDirectory()) continue;
      } catch (_) { continue; }
      let total = null;
      let free = null;
      try {
        if (typeof fs.promises.statfs === 'function') {
          const st = await fs.promises.statfs(root);
          total = Number(st.blocks) * Number(st.bsize);
          free = Number(st.bavail) * Number(st.bsize);
        }
      } catch (_) { /* 网络盘 / 权限受限时只显示盘符 */ }
      out.push({ letter: letter + ':', path: root, total, free, system: letter === sysLetter });
    }
    return out;
  }

  async folderAdd(dir) {
    const p = U.normalizePath(dir);
    let stat;
    try { stat = fs.statSync(p); } catch (_) { stat = null; }
    if (!stat || !stat.isDirectory()) throw new Error('目录不存在或不是文件夹：' + p);
    const folders = this.folders();
    const existed = folders.find((f) => U.pathKey(f.path) === U.pathKey(p));
    if (existed) return existed;
    const folder = {
      id: U.uid('fld'), path: p, enabled: true, recursive: true,
      addedAt: U.now(), lastScanAt: null,
    };
    folders.push(folder);
    await this.store.updateSettings({ folders });
    this.refreshWatch();
    return folder;
  }

  async folderUpdate(id, patch = {}) {
    const folders = this.folders();
    const i = folders.findIndex((f) => String(f.id) === String(id));
    if (i < 0) throw new Error('找不到该监控目录');
    folders[i] = { ...folders[i], ...patch, id: folders[i].id };
    await this.store.updateSettings({ folders });
    this.refreshWatch();
    return folders[i];
  }

  async folderRemove(id) {
    const before = this.folders();
    const folders = before.filter((f) => String(f.id) !== String(id));
    if (folders.length === before.length) throw new Error('找不到该监控目录');
    // 安全：仅停止监视，不删除已有索引与任何人工元数据
    await this.store.updateSettings({ folders });
    this.refreshWatch();
    return { removed: 1 };
  }

  refreshWatch() {
    try { if (this.watcher) this.watcher.refresh(); } catch (_) { /* 忽略 */ }
  }

  // ---------------- 扫描 ----------------

  async scanStart({ folderIds, force = false } = {}) {
    if (this._scanning || this.scanner.getStatus().running) {
      return { started: false, reason: '正在扫描中，请稍候' };
    }
    this._scanning = true;
    setImmediate(async () => {
      try {
        await this.scanner.scanAll({ folderIds, force: !!force });
      } catch (e) {
        this._scanning = false;
        const msg = '扫描失败：' + (e && e.message ? e.message : String(e));
        this.emitToRenderer('app:error', { message: msg });
        this.emitToRenderer('scan:done', {
          added: 0, updated: 0, unchanged: 0, missing: 0, failed: 0, duration: 0,
          files: [], duplicateGroups: 0, error: msg,
        });
      }
    });
    return { started: true };
  }

  scanStatus() {
    const s = this.scanner.getStatus();
    return { ...s, running: !!(s.running || this._scanning) };
  }

  // ---------------- 撤销栈 ----------------

  /** 写操作前记录受影响记录的完整快照；null 表示该记录原本不存在 */
  snapshot(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    const models = this.store.getLibrary().models || {};
    const records = {};
    for (const id of list) {
      records[id] = models[id] ? JSON.parse(JSON.stringify(models[id])) : null;
    }
    this._undoStack.push({ ids: list, records, at: Date.now() });
    if (this._undoStack.length > 30) this._undoStack.shift();
  }

  async undo() {
    const snap = this._undoStack.pop();
    if (!snap) return { ok: false, reason: '没有可撤销的操作' };
    await this.store.updateLibrary((lib) => {
      for (const [id, rec] of Object.entries(snap.records)) {
        if (rec) lib.models[id] = rec;
        else delete lib.models[id];
      }
    }, 'undo');
    return { ok: true, restored: snap.ids.length };
  }

  // ---------------- 聚合 ----------------

  getInfo() {
    let version = '1.0.0';
    try { version = require('../package.json').version || version; } catch (_) { /* 忽略 */ }
    return {
      version,
      electron: process.versions.electron || '—',
      node: process.versions.node || '—',
      platform: process.platform,
      dataDir: cpaths.getDataDir(),
      libraryPath: cpaths.getLibraryPath(),
      thumbsDir: cpaths.getThumbsDir(),
    };
  }

  /**
   * 把旧模型库里的 .gcode / .gcode.3mf 记录迁入切片索引，再从模型库移除。
   * 源文件不复制、不删除；迁不动的记录不动，避免误删用户入口。
   */
  async migrateGcodeFromLibrary() {
    const recs = this.library.findSlicedRecords();
    if (!recs.length) return { moved: 0, removed: 0, failed: [] };
    const result = await this.sliced.importFiles(recs.map((r) => r.path));
    const okCount = (result.added || 0) + (result.updated || 0) + (result.unchanged || 0);
    if (!okCount) {
      return { moved: 0, removed: 0, failed: result.failed, error: '切片索引导入失败，模型库记录保持不变' };
    }
    const removed = await this.library.remove(recs.map((r) => r.id));
    return { moved: okCount, removed: removed.removed || 0, failed: result.failed };
  }

  bootstrap() {
    const info = this.getInfo();
    // 启动时各独立 JSON 的恢复状态：库/设置来自 store，库存流水来自 stock。
    // 全部收进 recoveries，recovery 保留第一个以兼容旧渲染层。
    const recoveries = [];
    if (this.store.recovery) recoveries.push(this.store.recovery);
    const stockRec = this.stock && this.stock.recovery;
    if (stockRec) {
      const backup = stockRec.backup ? path.basename(stockRec.backup) : '';
      recoveries.push({
        ...stockRec,
        scope: 'stock',
        message: backup
          ? '耗材库存流水文件已损坏，已用空流水启动；原文件已另存为 ' + backup + '。可在数据目录中找回。'
          : '耗材库存流水文件已损坏且无法另存备份；为避免覆盖原文件，库存流水已停止写入。',
      });
    }
    return {
      version: info.version,
      dataDir: cpaths.getDataDir(),
      info,
      settings: this.store.getSettings(),
      categories: this.library.categories(),
      tags: this.library.tags(),
      views: this.library.views(),
      libraryVersion: this.store.getVersion(),
      stats: this.library.stats(),
      smartCounts: this.library.smartCounts(),
      receiptsCount: this.receipts.list().length,
      folders: this.folders(),
      slicers: this.slicer.list(),
      backups: this.store.listBackups(),
      scanStatus: this.scanStatus(),
      // 启动时数据文件出过问题（损坏留底/从备份恢复）就给渲染层一句话，别让用户以为配置自己没了
      recovery: recoveries[0] || null,
      recoveries,
      sliced: {
        stats: this.sliced.stats(),
        folders: this.sliced.folders(),
        scanStatus: this.sliced.scanStatus(),
      },
    };
  }

  /** 缩略图重生成：ids 为空表示全部 */
  async thumbRegenerate(ids, force = true) {
    let list = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!list.length) list = Object.keys(this.store.getLibrary().models || {});
    return this.thumbs.regenerate(list, { force: !!force });
  }

  // ---------------------------------------------------------------- 快造 U1 转换

  /**
   * 按关键词找切片软件（bambu / snapmaker）。找不到就抛出可读原因。
   *
   * 注意：探测结果每次都是新造的随机 id，不在设置里。所以返回的对象可能带 `__transient`
   * 标记，调用方必须把对象整体传给 slicer.open / openPaths，不能只传 id（否则查不到）。
   */
  async _slicerByHint(hint) {
    // 「快造」只认 snapmaker / 快造，不能把裸 orca 算进来：
    // 本机可能同时装着原版 OrcaSlicer（实测是 Microsoft Store 版 2.5.0，
    // exe 叫 orca-slicer.exe，一启动就崩），它没有任何快造的东西，
    // 却因为名字里有 orca 被误判成快造 —— 用它打开 U1 工程是错的。
    const isSnap = hint === 'snapmaker';
    const isOfficialOrca = hint === 'orca-official';
    const isCreality = hint === 'creality';
    const re = isSnap ? /snapmaker|快造/i
      : isOfficialOrca ? /orca[-_ ]?slicer|orcaslicer/i
      : isCreality ? /creality|创想/i
      : /bambu|拓竹/i;
    const label = (s) => String(s.name || '') + ' ' + String(s.exePath || '');
    const isSnapName = (s) => /snapmaker|快造/i.test(label(s));
    const isPlainOrca = (s) => /orca/i.test(label(s));
    // 官方 Orca 必须排除快造版：两个 exe 名都含 orca，只按名字匹配必然误判
    const match = (s) => re.test(label(s)) && (!isOfficialOrca || !isSnapName(s));

    const list = this.slicer.list();
    const hit = list.find((s) => s.enabled !== false && match(s));
    if (hit) return hit;

    // 设置里没有就探测一次；结果按关键词缓存，避免每次打开都扫一遍磁盘
    if (!this._detectedSlicers) {
      try { this._detectedSlicers = await this.slicer.detect(); } catch (_) { this._detectedSlicers = []; }
    }
    const d = this._detectedSlicers.find(match);
    if (d) return Object.assign({}, d, { __transient: true });

    if (isSnap) {
      const wrong = list.find(isPlainOrca) || this._detectedSlicers.find(isPlainOrca);
      if (wrong) {
        throw new Error('找到的是原版 OrcaSlicer（' + wrong.exePath + '），不是快造 Orca。'
          + '快造请指向 C:\\Program Files\\Snapmaker_Orca\\snapmaker-orca.exe');
      }
      throw new Error('没有找到快造 Orca。请先在设置 → 切片软件里添加 snapmaker-orca.exe');
    }
    if (isOfficialOrca) {
      const wrong = list.find(isSnapName) || this._detectedSlicers.find(isSnapName);
      if (wrong) {
        throw new Error('找到的是快造 Orca（' + wrong.exePath + '），不是官方 OrcaSlicer。'
          + '官方版请指向 C:\\Program Files\\OrcaSlicer\\orca-slicer.exe');
      }
      throw new Error('没有找到官方 OrcaSlicer。请先在设置 → 切片软件里添加 orca-slicer.exe');
    }
    if (isCreality) {
      throw new Error('没有找到创想三维切片软件（Creality Print）。请先在设置 → 切片软件里添加 CrealityPrint.exe');
    }
    throw new Error('没有找到 Bambu Studio。请先在设置 → 切片软件里添加 bambu-studio.exe');
  }

  /**
   * 检查某个 Orca 是否具备切片 U1 所需的完整机器预设。
   *
   * 为什么需要：官方 OrcaSlicer 的 resources/profiles/Snapmaker 里只有 U1 的床贴图，
   * 没有 machine JSON；用户在界面里看到的 "Snapmaker U1" 可能只是一个 inherits 悬空的壳。
   * 这种情况切片不会报错，但 printable_area 会退回 200×200 兜底，G-code 拿到 U1 上不能打。
   */
  u1PresetForOrca(exePath) {
    const isComplete = (file) => {
      try {
        const txt = fs.readFileSync(file, 'utf8');
        const j = JSON.parse(txt.charCodeAt(0) === 0xfeff ? txt.slice(1) : txt);
        return !!(j && Array.isArray(j.printable_area) && j.printable_area.length);
      } catch (_) {
        return false;
      }
    };

    const dir = path.dirname(String(exePath || ''));
    const resFile = path.join(dir, 'resources', 'profiles', 'Snapmaker', 'machine', 'Snapmaker U1 (0.4 nozzle).json');
    if (isComplete(resFile)) return { ok: true, source: 'resources', file: resFile };

    // 用户 profile：%APPDATA%/OrcaSlicer/user/<任意 profile>/machine/*U1*.json
    const appData = process.env.APPDATA || '';
    for (const name of ['OrcaSlicer', 'orca-slicer', 'OrcaSlicerNightly']) {
      const userRoot = path.join(appData, name, 'user');
      let profiles = [];
      try {
        profiles = fs.readdirSync(userRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory()).map((d) => d.name);
      } catch (_) { continue; }
      for (const p of profiles) {
        const mdir = path.join(userRoot, p, 'machine');
        let files = [];
        try { files = fs.readdirSync(mdir); } catch (_) { continue; }
        for (const f of files) {
          if (!/\.json$/i.test(f) || !/U1/i.test(f)) continue;
          const file = path.join(mdir, f);
          if (isComplete(file)) return { ok: true, source: 'user', file };
        }
      }
    }
    return {
      ok: false,
      reason: '官方 OrcaSlicer 缺少 Snapmaker U1 的完整机器预设（没有 printable_area），'
        + '切片时会退回 200×200 兜底床',
    };
  }

  /**
   * 探测出来的切片软件不在设置里。既然用户刚用它成功打开了文件，就顺手记下来，
   * 免得下次还要重新扫磁盘、设置页里也一直空着。
   */
  async _persistSlicer(sl, success) {
    if (!success || !sl || !sl.__transient) return;
    try {
      await this.slicer.add({ name: sl.name, exePath: sl.exePath });
      this._detectedSlicers = null; // 下次重新探测时会看到设置里已有
      this.emitToRenderer('app:toast', { type: 'info', message: '已把「' + sl.name + '」加入切片软件列表' });
    } catch (_) { /* 记不住不影响本次打开 */ }
  }

  /** 快造预设与安装状态，给设置页用 */
  u1Status() {
    let filaments = [], processes = [], orcaDir = '', error = null;
    try {
      filaments = this.orcapresets.list('filament');
      processes = this.orcapresets.list('process');
      orcaDir = this.orcapresets.installDir();
    } catch (e) {
      error = e.message;
    }
    const crealityItem = this.slicer.list().find((s) => s.enabled !== false && /creality|创想/i.test(`${s.name || ''} ${s.exePath || ''}`));
    return {
      orcaDir,
      error,
      filaments,
      processes,
      crealityMachines: this.creality.listMachines(crealityItem ? crealityItem.exePath : ''),
      settings: this.u1.settings(),
      cache: this.u1.cacheStats(),
      filamentSummary: this.u1.settings().filamentPreset
        ? this.orcapresets.summary('filament', this.u1.settings().filamentPreset) : null,
    };
  }

  /** 转换一个模型（以库 id 指定），产物进缓存目录，源文件不动 */
  async u1Convert(id, opts = {}) {
    const rec = this.library.get(id);
    if (!rec) throw new Error('找不到该模型');
    const p = String(rec.path || '');
    if (!/\.3mf$/i.test(p)) throw new Error('只有 .3mf 文件需要转换（当前：' + path.basename(p) + '）');
    if (!fs.existsSync(p)) throw new Error('源文件已失效：' + p);
    const r = await this.u1.convert(p, opts);
    return Object.assign({ id, srcPath: p }, r);
  }

  u1Cancel() { return this.u1.cancel(); }
  u1ClearCache(days) { return this.u1.clearCache({ days: Number(days) || 0 }); }
  u1PresetsInvalidate() { this.orcapresets.invalidate(); return true; }

  // ---------------------------------------------------------------- 打印机

  printersList() { return this.printers.list(); }
  printersSnapshot() {
    const snap = this.printers.snapshot();
    // 缓存还是空的（刚打开面板/刚启动），先踢一次刷新，界面马上会有推送
    if (snap.length && snap.every((x) => !x.updatedAt)) this.printers.tick().catch(() => {});
    return snap;
  }
  printerAdd(cfg) { return this.printers.add(cfg || {}); }
  printerUpdate(id, patch) { return this.printers.update(id, patch || {}); }
  printerRemove(id) { return this.printers.remove(id); }
  printersReorder(ids) { return this.printers.reorder(ids || []); }
  printerTest(id) { return this.printers.test(id); }
  printerAction(id, cmd) { return this.printers.action(id, cmd); }
  printerSetTemp(id, temps) { return this.printers.setTemp(id, temps || {}); }
  printerSetSpeed(id, pct) { return this.printers.setSpeed(id, pct); }
  printerSetFan(id, pct) { return this.printers.setFan(id, pct); }
  printerSetLight(id, on) { return this.printers.setLight(id, on); }
  printerMotion(id, opts) { return this.printers.motion(id, opts || {}); }
  printerEmergencyStop(id) { return this.printers.emergencyStop(id); }
  printerFiles(id, limit) { return this.printers.listFiles(id, limit); }
  printerStartFile(id, fileName) { return this.printers.startFile(id, fileName); }
  printerKlipperAction(id, opts) { return this.printers.klipperAction(id, opts || {}); }
  printerProbeScreen(id, force) { return this.printers.probeRemoteScreen(id, !!force); }
  printerSendJob(id, filePath, opts) { return this.printers.sendJob(id, filePath, opts || {}); }

  /** 从切片模型库一键发送文件到指定打印机开始打印 */
  async slicedSendToPrinter({
    slicedId, printerId, plateIndex = 1, start = true,
    useAms, amsMapping, bedLeveling, flowCalibration, flowCali, timelapse,
  } = {}) {
    const rec = this.sliced.get(slicedId);
    if (!rec) throw new Error('找不到该切片记录，可能已被移除');
    if (!rec.path || !fs.existsSync(rec.path)) throw new Error('切片源文件不存在：' + (rec.path || ''));
    const printer = this.printers.get(printerId);
    if (!printer) throw new Error('找不到目标打印机，请先在设备中心确认');
    const plate = Math.max(1, Math.round(Number(plateIndex) || 1));
    const result = await this.printers.sendJob(printer.id, rec.path, {
      plateIndex: plate,
      start: start !== false,
      useAms: useAms === true,
      amsMapping: Array.isArray(amsMapping) ? amsMapping : undefined,
      bedLeveling: bedLeveling !== undefined ? !!bedLeveling : undefined,
      flowCalibration: (flowCalibration === true || flowCali === true),
      timelapse: timelapse === true,
    });
    try { await this.sliced.recordSent(rec.id, printer.id, printer.name); } catch (_) { /* 记录历史失败不影响发单 */ }
    return {
      ok: true,
      slicedId: rec.id,
      printerId: printer.id,
      printerName: printer.name,
      plateIndex: plate,
      started: start !== false,
      result,
    };
  }

  printersDiscover(opts) { return this.printers.discover(opts || {}); }

  // ---- 打印监控（曲线 / 通知）----
  monitorHistory(id, limit) { return this.monitor.history(id || null, limit); }
  monitorLatest(id) { return this.monitor.latest(id || null); }
  monitorStatus() { return this.monitor.status(); }
  monitorClear(id) { return this.monitor.clear(id || null); }
  notifyTest() { return this.monitor.testNotify(); }

  // ---- 13 · 打印回执 / 耗材库 / 成本账本 ----

  /** 统一计算回执克数 / 来源 / 成本 / 扣库存明细（实时与监控补录共用） */
  _resolveReceiptMetrics(jobName, model, printerWeightG) {
    const filamentList = this.filaments.list();
    const defaultFilament = this.filaments.getDefault();
    let weightG = null;
    let weightSource = '';
    let costTotal = 0;
    let filamentNames = [];
    let costParts = [];
    if (model) {
      try {
        const c = cost.costOf(model, filamentList, { defaultFilament });
        weightG = c.weightG;
        if (weightG > 0) weightSource = 'meta';
        costTotal = c.total;
        filamentNames = c.parts.map((p) => p.name).filter(Boolean);
        costParts = c.parts;
      } catch (_) { /* 成本算不出来也要落回执 */ }
    }
    // 兜底克数 1：本地切片库（.gcode / .gcode.3mf）匹配同名任务的预估克数（仅调用一次）
    if (!(weightG > 0) && this.sliced && typeof this.sliced.list === 'function') {
      try {
        const slicedRes = this.sliced.list();
        const slicedItems = Array.isArray(slicedRes) ? slicedRes : ((slicedRes && slicedRes.items) || []);
        if (Array.isArray(slicedItems) && slicedItems.length) {
          const hit = matchModel(jobName, slicedItems) || (matchModelFuzzy(jobName, slicedItems) || {}).model;
          if (hit && Number(hit.weightG) > 0) {
            weightG = Math.round(Number(hit.weightG) * 100) / 100;
            weightSource = 'gcode';
          }
        }
      } catch (_) { /* 忽略切片库匹配失败 */ }
    }
    // 兜底克数 2：打印机上报的挤出长度换算克数（Moonraker print_stats.filament_used）
    if (!(weightG > 0) && Number(printerWeightG) > 0) {
      weightG = Math.round(Number(printerWeightG) * 100) / 100;
      weightSource = 'printer';
    }
    // 若克数来自 gcode/printer 且之前未算出成本，优先使用用户设置的默认耗材估算并同步生成扣库存明细
    if (weightG > 0 && costTotal <= 0) {
      try {
        const arr = Array.isArray(filamentList) ? filamentList : ((filamentList && filamentList.items) || []);
        const defFil = (defaultFilament && Number(defaultFilament.pricePerKg) > 0 ? defaultFilament : null)
          || arr.find((f) => f && f.id === (filamentList && filamentList.defaultId) && Number(f.pricePerKg) > 0)
          || arr.find((f) => f && Number(f.pricePerKg) > 0)
          || null;
        if (defFil) {
          const cVal = Math.round((weightG * Number(defFil.pricePerKg) / 1000) * 100) / 100;
          costTotal = cVal;
          if (!filamentNames.length && defFil.name) filamentNames = [defFil.name];
          if (!costParts.length) {
            costParts = [{
              filamentId: defFil.id,
              name: defFil.name || '',
              color: defFil.color || null,
              grams: weightG,
              pricePerKg: Number(defFil.pricePerKg) || 0,
              cost: cVal,
            }];
          }
        }
      } catch (_) { /* 忽略成本估算失败 */ }
    }
    return { weightG, weightSource, costTotal, filamentNames, costParts };
  }

  /** 将回执克数回填到高置信度匹配的模型（不覆盖 3MF 内置或手动克数） */
  async _backfillModelWeight(model, weightG) {
    if (!model || !(weightG > 0)) return;
    if (model.meta && Number(model.meta.weightG) > 0 && model.meta.weightSource !== 'receipt') return;
    try {
      await this.store.updateLibrary((lib) => {
        const rec = lib.models && lib.models[model.id];
        if (!rec) return;
        rec.meta = rec.meta || {};
        rec.meta.weightG = weightG;
        rec.meta.weightSource = 'receipt';
        rec.updatedAt = Date.now();
      }, 'receipt-weight');
      this.emitToRenderer('lib:changed', { reason: 'receipt-weight', ids: [model.id] });
    } catch (_) { /* 回填失败不影响回执 */ }
  }

  /** monitor 'job' 终态 → 落回执；成功且匹配到模型时自动回写状态（用户 2026-11-16 确认） */
  async _onPrintJob(j) {
    if (!j) return null;
    // 防御性跳过拓竹内置自动校准任务
    const rawName = String(j.jobName || '').trim();
    if (/(?:^|[\\/])auto_cali_|cali_for_user_param/i.test(rawName)) return null;

    const models = this._liveModels();
    const isPlaceholderName = !rawName || /^(当前任务|未命名任务)$/.test(rawName);

    // 兜底文案（当前任务/未命名任务）必须在精确与模糊匹配之前拦截
    let model = null;
    let score = 0;
    if (!isPlaceholderName) {
      model = matchModel(j.jobName, models);
      score = model ? 1 : 0;
      if (!model) {
        const fuzzy = matchModelFuzzy(j.jobName, models);
        if (fuzzy.model) { model = fuzzy.model; score = fuzzy.score; }
      }
    }

    // 去重：掉线重连、重启补判都可能对同一次打印再发一次终态事件
    const dup = this.receipts.findRecentJob(j.printerId, j.jobName, j.at, 6 * 3600 * 1000, j.startedAt);
    if (dup) return dup;

    const { weightG, weightSource, costTotal, filamentNames, costParts } =
      this._resolveReceiptMetrics(j.jobName, model, j.weightG);

    // 异常分类：仅在打印失败时计算类别与排查建议
    const errInfo = j.result === 'error'
      ? classifyError({ errorCode: j.errorCode, errorDetail: j.errorDetail, hms: j.hms })
      : null;

    // 一次原子写盘完成回执与自动关联
    const receipt = await this.receipts.add({
      jobName: j.jobName,
      printerId: j.printerId,
      printerName: j.printerName,
      result: j.result,
      startedAt: j.startedAt,
      endedAt: j.at,
      modelId: model ? model.id : null,
      modelTitle: model ? (model.title || model.fileName || '') : null,
      linkedManually: false,
      weightG,
      weightSource,
      cost: costTotal,
      filamentNames,
      errorCategory: errInfo ? errInfo.category : '',
      errorCode: errInfo ? errInfo.code : '',
      errorDetail: errInfo ? errInfo.detail : '',
      errorTip: errInfo ? errInfo.tip : '',
    });

    // 只有匹配很确定时才回写打印状态：模糊匹配只用来记账，不该动「已打印」标记
    if (j.result === 'finished' && model && score >= 0.9) {
      try { await this.library.setPrintStatus([model.id], 'printed'); }
      catch (_) { /* 状态回写失败不影响回执本身 */ }
      await this._backfillModelWeight(model, weightG);
    }
    // D · 库存扣减：只在成功打印时扣；同一回执同一耗材幂等
    if (receipt && j.result === 'finished' && costParts.length) {
      try {
        const sd = await this.stock.deductReceipt(receipt, costParts);
        if (sd && sd.deducted && sd.deducted.length) {
          await this._notifyLowStock();
          this.emitToRenderer('stock:changed', { receiptId: receipt.id });
        }
      } catch (_) { /* 扣库存失败不影响回执 */ }
    }
    this.emitToRenderer('receipts:changed', { id: receipt.id, result: j.result });
    this.achievementsList().catch(() => {});
    return receipt;
  }

  /**
   * 补录历史漏记的回执：从监控采样里找「最后一个点 ≥95% 但没对应回执」的 session。
   * 只补最近 7 天，且同一任务 6 小时内已有回执就跳过——宁可少补，不能补出重复账。
   * 补出来的回执 note 标明来源，方便用户判断要不要改。
   */
  async receiptsBackfillFromMonitor() {
    let list = [];
    try { list = this.monitor.missedCompletions(120) || []; } catch (_) { return { ok: false, created: 0 }; }
    const models = this._liveModels();
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    let created = 0;
    for (const s of list) {
      if (!s || !s.endedAt || s.endedAt < cutoff) continue;
      if (/(?:^|[\\/])auto_cali_|cali_for_user_param/i.test(String(s.jobName || ''))) continue;
      // 6 小时窗口和实时去重保持一致：同一个任务被切成多段 session 时，
      // 阈值太小会给同一次打印补出两三条账。
      if (this.receipts.findRecentJob(s.printerId, s.jobName, s.endedAt, 6 * 3600 * 1000, s.startedAt)) continue;
      let model = null;
      let score = 0;
      const rawName = String(s.jobName || '').trim();
      if (rawName && !/^(当前任务|未命名任务)$/.test(rawName)) {
        model = matchModel(s.jobName, models);
        score = model ? 1 : 0;
        if (!model) {
          const f = matchModelFuzzy(s.jobName, models);
          if (f.model) { model = f.model; score = f.score; }
        }
      }
      const { weightG, weightSource, costTotal, filamentNames, costParts } =
        this._resolveReceiptMetrics(s.jobName, model, s.weightG);
      const rec = await this.receipts.add({
        jobName: s.jobName,
        printerId: s.printerId,
        printerName: s.printerName,
        result: 'finished',
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        modelId: model ? model.id : null,
        modelTitle: model ? (model.title || model.fileName || '') : null,
        linkedManually: false,
        weightG,
        weightSource,
        cost: costTotal,
        filamentNames,
        note: '由打印监控补录（完成时未记录回执）',
      });
      if (model && score >= 0.9) {
        await this._backfillModelWeight(model, weightG);
      }
      if (costParts.length) {
        try { await this.stock.deductReceipt(rec, costParts); } catch (_) { /* 忽略 */ }
      }
      created++;
    }
    if (created) this.emitToRenderer('receipts:changed', { backfilled: created });
    return { ok: true, created };
  }

  /**
   * 给还没关联模型的回执补做自动关联（设置页/回执页的「自动关联」按钮，以及启动后台跑一次）。
   * 只写 modelId/modelTitle，不动成本与用料快照——那些是打印当时的事实。
   */
  async receiptsAutoLink() {
    const models = this._liveModels();
    const items = this.receipts.list();
    const pending = items.filter((r) => r && !r.modelId && r.jobName);
    let linked = 0;
    const ambiguous = [];
    for (const r of pending) {
      const m = matchModel(r.jobName, models);
      if (m) {
        await this.receipts.linkModel(r.id, m.id, m.title || m.fileName || '', { manual: false });
        linked++;
        continue;
      }
      const fuzzy = matchModelFuzzy(r.jobName, models);
      if (fuzzy.model) {
        await this.receipts.linkModel(r.id, fuzzy.model.id,
          fuzzy.model.title || fuzzy.model.fileName || '', { manual: false });
        linked++;
      } else if (fuzzy.ambiguous) {
        ambiguous.push(r.id);
      }
    }
    if (linked) this.emitToRenderer('receipts:changed', { autoLinked: linked });
    return { ok: true, checked: pending.length, linked, ambiguous: ambiguous.length };
  }

  // ---- G · 以图搜图 ----
  _imgModels() {
    return Object.values(this.store.getLibrary().models || {}).filter((r) =>
      r && r.status !== 'missing' && r.status !== 'quarantined' && r.thumbnail && r.status !== 'broken');
  }

  _hashThumb(rec) {
    if (!nativeImage) return null;
    const file = this.thumbs.getPath(rec.thumbnail);
    if (!file || !fs.existsSync(file)) return null;
    try {
      const img = nativeImage.createFromPath(file);
      if (!img || img.isEmpty()) return null;
      const small = img.resize({ width: 9, height: 8, quality: 'good' });
      const bmp = small.toBitmap();
      return dhashFromGray(grayFromBitmap(bmp, 9, 8, { channels: 4, order: 'bgra' }));
    } catch (_) { return null; }
  }

  imgHashStatus() {
    const models = this._imgModels();
    return {
      total: models.length,
      hashed: models.filter((r) => this.imgIndex.has(r.id)).length,
      pending: models.filter((r) => !this.imgIndex.has(r.id)).length,
      running: this._imgRunning,
      enabled: true,
    };
  }

  async imgHashRun(opts) {
    const force = !!(opts && opts.force);
    if (this._imgRunning) return { ok: false, running: true };
    this._imgRunning = true;
    this._imgStop = false;
    const models = this._imgModels();
    let done = 0, failed = 0, computed = 0;
    const t0 = Date.now();
    try {
      for (const rec of models) {
        if (this._imgStop) break;
        if (!force && this.imgIndex.has(rec.id)) { done++; continue; }
        const h = this._hashThumb(rec);
        if (h) { this.imgIndex.set(rec.id, h); computed++; }
        else failed++;
        done++;
        if (done % 5 === 0 || done === models.length) {
          this.emitToRenderer('img:progress', { done, total: models.length, failed, running: true });
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (done === models.length) await this.imgIndex.prune(models.map((r) => r.id));
      await this.imgIndex.flush();
      const status = this.imgHashStatus();
      if (computed) this.emitToRenderer('img:changed', { computed });
      return { ok: true, ...status, computed, failed, ms: Date.now() - t0 };
    } finally {
      this._imgRunning = false;
      this._imgStop = false;
      this.emitToRenderer('img:progress', { done, total: models.length, failed, running: false });
    }
  }

  imgHashStop() {
    if (!this._imgRunning) return { ok: true, running: false };
    this._imgStop = true;
    return { ok: true, stopping: true };
  }

  /** 按模型 id 或外部图片找相似；返回按分数排序的模型摘要 */
  async imgFindSimilar(payload) {
    const p = payload || {};
    let hash = null;
    let excludeId = null;
    if (p.id) {
      const rec = this.store.getLibrary().models[p.id];
      if (!rec) throw new Error('找不到这个模型');
      excludeId = rec.id;
      hash = this.imgIndex.get(rec.id) && this.imgIndex.get(rec.id).h;
      if (!hash) {
        hash = this._hashThumb(rec);
        if (!hash) throw new Error('这个模型没有可用缩略图');
        this.imgIndex.set(rec.id, hash);
        await this.imgIndex.flush();
      }
    } else {
      const src = p.dataUrl || p.filePath;
      if (!src || !nativeImage) throw new Error('没有可用的图片');
      const img = p.dataUrl
        ? nativeImage.createFromDataURL(String(p.dataUrl))
        : nativeImage.createFromPath(String(p.filePath));
      if (!img || img.isEmpty()) throw new Error('图片读不出来（支持 PNG / JPG）');
      const small = img.resize({ width: 9, height: 8, quality: 'good' });
      hash = dhashFromGray(grayFromBitmap(small.toBitmap(), 9, 8, { channels: 4, order: 'bgra' }));
    }
    const near = this.imgIndex.nearest(hash, p.limit || 24, p.maxDistance == null ? 12 : p.maxDistance);
    const models = this.store.getLibrary().models || {};
    const items = [];
    for (const n of near) {
      if (excludeId && n.id === excludeId) continue;
      const rec = models[n.id];
      if (!rec || rec.status === 'missing' || rec.status === 'quarantined') continue;
      items.push({
        id: rec.id, title: rec.title || rec.fileName || '', fileName: rec.fileName,
        thumbnail: rec.thumbnail, size: rec.size, score: n.score, distance: n.distance,
      });
    }
    return { ok: true, hash, total: items.length, items };
  }

  // ---- I · 周报 / 成就 / 护照 ----
  weeklyReport(weekOffset) {
    const l = this.store.getLibrary();
    return buildWeekly({
      models: this._liveModels(),
      receipts: this.receipts.list(),
      categories: l.categories || [],
      now: Date.now(),
      weekOffset: Number(weekOffset) || 0,
    });
  }

  async achievementsList(opts) {
    const r = await this.achievements.evaluate({ models: this._liveModels(), receipts: this.receipts.list() });
    if ((!opts || opts.notify !== false) && r.newly.length) {
      for (const a of r.newly) {
        this.emitToRenderer('app:toast', { type: 'success', message: '成就解锁：' + a.title });
      }
    }
    return r;
  }

  passportGet(id) {
    const rec = this.store.getLibrary().models[id];
    if (!rec) throw new Error('找不到这个模型');
    return { id: rec.id, ...passport.normalizeLicense(rec), presets: passport.PRESETS };
  }

  async passportUpdate(id, patch) {
    const p = patch || {};
    const data = {};
    for (const k of passport.PASSPORT_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(p, k)) data[k] = p[k];
    }
    if (data.commercialUse === '') data.commercialUse = null;
    const rec = await this.library.update(id, data);
    this.store.emit('change', { reason: 'passport', id });
    return { ok: true, id, ...passport.normalizeLicense(rec) };
  }

  passportCsv() {
    const l = this.store.getLibrary();
    const models = this._liveModels();
    return { csv: passport.passportCsv(models, l.categories || []), count: models.length };
  }

  // ---- F · 自然语言搜索：纯本地解析，不联网 ----
  nlParse(text) {
    const l = this.store.getLibrary();
    const lang = ((this.store.getSettings().ui || {}).language) || 'zh-CN';
    return parseNL(text, { now: Date.now(), categories: l.categories || [], tags: l.tags || [], lang });
  }

  filamentsList() { return this.filaments.list(); }
  async filamentCreate(data) {
    const r = await this.filaments.create(data);
    this.emitToRenderer('filaments:changed', { action: 'create', id: r.id });
    return r;
  }
  async filamentUpdate(id, patch) {
    const r = await this.filaments.update(id, patch);
    this.emitToRenderer('filaments:changed', { action: 'update', id });
    return r;
  }
  async filamentRemove(id) {
    const r = await this.filaments.remove(id);
    this.emitToRenderer('filaments:changed', { action: 'remove', id });
    return r;
  }
  async filamentSetDefault(id) {
    const r = await this.filaments.setDefault(id);
    this.emitToRenderer('filaments:changed', { action: 'default', id: r.defaultId });
    return r;
  }

  // ---- D · 库存 ----
  stockOverview() { return this.stock.overview(); }
  stockStatus(filamentId) { return this.stock.status(filamentId); }
  stockLog(limit) { return { items: this.stock.log(limit) }; }
  async stockAdjust(payload) {
    const r = await this.stock.adjust(payload || {});
    this.emitToRenderer('filaments:changed', { action: 'stock', id: (payload || {}).filamentId });
    this.emitToRenderer('stock:changed', { id: (payload || {}).filamentId });
    await this._notifyLowStock();
    return r;
  }
  async stockUndo(id) {
    const r = await this.stock.undo(id);
    this.emitToRenderer('filaments:changed', { action: 'stock-undo', id: r && r.status && r.status.id });
    this.emitToRenderer('stock:changed', { action: 'undo' });
    return r;
  }
  stockLowList() { return { items: this.stock.lowList() }; }
  stockShoppingList() { return { items: this.stock.shoppingList() }; }
  stockShoppingCsv() { return { csv: this.stock.shoppingCsv(), count: this.stock.shoppingList().length }; }

  /** 低库存提醒：每卷每天最多一次；关掉设置就不弹 */
  async _notifyLowStock() {
    const cfg = (this.store.getSettings().inventory || {});
    if (cfg.lowStockNotify === false) return;
    const now = Date.now();
    const DAY = 24 * 3600 * 1000;
    for (const it of this.stock.lowList()) {
      if (it.lowNotifiedAt && now - it.lowNotifiedAt < DAY) continue;
      this.emitToRenderer('app:toast', {
        type: 'warn',
        message: '耗材「' + it.name + '」快用完了：约剩 ' + Math.round(it.stockG) + ' g（阈值 ' + Math.round(it.lowG) + ' g）',
      });
      try { await this.stock.markLowNotified(it.id); } catch (_) { /* 忽略 */ }
    }
  }
  async filamentSetImage(id, filePath) {
    const r = await this.filaments.setImage(id, filePath);
    this.emitToRenderer('filaments:changed', { action: 'image', id });
    return r;
  }
  /**
   * 导出原图给渲染层做裁剪 / 缩放预览（渲染层没有 Node 权限，读不了磁盘）。
   * 直接返回 data URL：图片本来就要整段送进 <img>，省一次 blob 生命周期管理。
   * 上限与落盘一致（8MB 原图），避免把几十 MB 的图塞进 IPC。
   */
  async filamentReadImage(filePath) {
    const src = String(filePath || '');
    if (!src) throw new Error('没有选择图片');
    const st = await fs.promises.stat(src);
    if (!st.isFile()) throw new Error('选择的不是文件');
    if (st.size > 8 * 1024 * 1024) throw new Error('原图超过 8MB，请先压缩后再导入');
    const buf = await fs.promises.readFile(src);
    const ext = sniffImageExt(buf);
    if (!ext) throw new Error('只支持 PNG / JPG 图片');
    return {
      name: path.basename(src),
      size: buf.length,
      mime: ext === '.png' ? 'image/png' : 'image/jpeg',
      dataUrl: 'data:' + (ext === '.png' ? 'image/png' : 'image/jpeg') + ';base64,' + buf.toString('base64'),
    };
  }
  /** 保存裁剪 / 缩放后的图片（前端 canvas 导出的 data URL）。 */
  async filamentSetImageData(id, dataUrl) {
    const s = String(dataUrl || '');
    const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
    if (!m) throw new Error('图片数据格式不对');
    const buf = Buffer.from(m[2], 'base64');
    const r = await this.filaments.setImageBuffer(id, buf);
    this.emitToRenderer('filaments:changed', { action: 'image', id });
    return r;
  }
  filamentImagePath(name) { return this.filaments.imagePath(name); }

  modelCost(id) {
    const rec = this.library.get(id);
    if (!rec) return { total: 0, parts: [], weightG: null, source: 'none', complete: false };
    return cost.costOf(rec, this.filaments.list(), { defaultFilament: this.filaments.getDefault() });
  }
  /** 按需读取并缓存多盘 3MF 的各盘缩略图（仅悬停触发，带轻量内存缓存） */
  async modelPlateThumbs(id) {
    const rec = this.library.get(id);
    if (!rec || !rec.path || /\.(stl|glb|stp|step)$/i.test(String(rec.fileName || rec.path))) {
      return { ok: false, total: 0, plates: [] };
    }
    if (!this._plateThumbCache) this._plateThumbCache = new Map();
    const key = String(rec.id) + '|' + String(rec.mtimeMs || 0);
    if (this._plateThumbCache.has(key)) {
      const hit = this._plateThumbCache.get(key);
      // 简单 LRU：命中后移到末尾
      this._plateThumbCache.delete(key);
      this._plateThumbCache.set(key, hit);
      return hit;
    }
    const res = await readPlateThumbnails(rec.path, { maxPlates: 12 });
    if (res && res.ok) {
      this._plateThumbCache.set(key, res);
      if (this._plateThumbCache.size > 40) {
        const oldest = this._plateThumbCache.keys().next().value;
        this._plateThumbCache.delete(oldest);
      }
    }
    return res;
  }
  /**
   * 卡片价格用的批量成本：一次 IPC 拿全部模型的 { id -> {total, complete} }。
   * 153 张卡片若逐条调 modelCost 就是 153 次 IPC，首屏会被拖垮；这里只算不写库，
   * filaments.list() 也只取一次。卡片是同步渲染的，只能读内存缓存，故由此接口供给。
   */
  modelsCosts() {
    return cost.costOfBatch(this.store.getLibrary().models || {}, this.filaments.list(),
      { defaultFilament: this.filaments.getDefault() });
  }
  async modelSetFilaments(id, links, weightG) {
    const patch = { filamentLinks: Array.isArray(links) ? links : [] };
    if (weightG != null) patch.costWeightG = weightG;
    await this.library.update(id, patch);
    return this.modelCost(id);
  }

  receiptsList(limit) { return { items: this.receipts.list(limit), summary: this.receipts.summary() }; }
  async receiptsClear() {
    const r = await this.receipts.clear();
    this.emitToRenderer('receipts:changed', { cleared: true });
    return r;
  }
  /** 删除选中的回执（只删记录，不动模型文件和模型库） */
  async receiptsDelete(ids) {
    const r = await this.receipts.delete(ids);
    this.emitToRenderer('receipts:changed', { deleted: r.deleted });
    return r;
  }
  /** 手动修改回执的用料与金额：只改历史快照，汇总按新值重算 */
  async receiptsUpdate(id, patch) {
    const r = await this.receipts.updateMetrics(id, patch || {});
    this.emitToRenderer('receipts:changed', { updated: String(id || '') });
    return r;
  }
  /**
   * 手动把回执关联到模型库里的某个模型；传 null 则清除关联。
   * 自动匹配不上或匹配错时由用户自己纠正，不改写原任务名、成本与用量快照。
   */
  async receiptsLinkModel(id, modelId) {
    if (!this.receipts.get(id)) throw new Error('找不到这条打印回执');
    const key = modelId ? String(modelId) : '';
    let model = null;
    if (key) {
      const models = this.store.getLibrary().models || {};
      model = models[key] || null;
      if (!model) throw new Error('找不到这个模型，请重新选择');
    }
    const r = await this.receipts.linkModel(
      id, key || null, model ? (model.title || model.fileName) : null
    );
    this.emitToRenderer('receipts:changed', { linked: r.ok, modelId: r.modelId });
    return r;
  }
  /** 已完成打印视图：回执 + 对应模型记录，供渲染层一次拿到 */
  receiptsWithModels(limit) {
    const models = this.store.getLibrary().models || {};
    const items = this.receipts.list(limit).map((r) => ({
      ...r,
      model: r.modelId ? (models[r.modelId] || null) : null,
    }));
    return { items, summary: this.receipts.summary() };
  }
  /** 曲线弹窗的全部数据：session 列表 + 选中 session + 已经算好坐标的画图模型 */
  monitorChart(id, sessionId) {
    const list = this.monitor.history(id || null, 100);
    const ses = sessionId ? list.find((s) => s.id === sessionId) : (list[0] || null);
    return {
      sessions: list.map((s) => ({
        id: s.id, jobName: s.jobName, printerName: s.printerName,
        startedAt: s.startedAt, points: s.points.length, endedAt: s.endedAt,
      })),
      session: ses,
      model: buildChartModel(ses),
    };
  }

  // ---- 拓竹云账号 ----
  bambuCloudStatus() { return this.bambuCloud.status(); }
  async bambuCloudLogin(o) { return this.bambuCloud.login(o || {}); }
  async bambuCloudLoginCode(o) { return this.bambuCloud.loginWithCode(o || {}); }
  async bambuCloudLogout() {
    const r = await this.bambuCloud.logout();
    this.printers.reload();
    this.emitToRenderer('printers:changed', { type: 'cloud-logout' });
    return r;
  }
  /** 拉一遍绑定设备，按序列号合并进打印机列表（存在就更新，不存在就新增为双通道模式） */
  async bambuCloudSync() {
    const devices = await this.bambuCloud.devices();
    const st = (this.store.getSettings && this.store.getSettings()) || {};
    const list = Array.isArray(st.printers) ? st.printers.map((x) => ({ ...x })) : [];
    for (const d of devices) {
      const i = list.findIndex((x) => x.kind === 'bambu' && x.serial === d.serial);
      if (i >= 0) {
        list[i].mode = 'auto';
        list[i].serial = d.serial;
        list[i].name = d.name || list[i].name;
        list[i].model = d.model || list[i].model;
        if (d.accessCode) list[i].accessCode = d.accessCode;   // 自动补访问码，用户不用手抄
      } else {
        list.push({
          id: 'pr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          kind: 'bambu', name: d.name, ip: '', serial: d.serial,
          accessCode: d.accessCode, model: d.model, mode: 'auto', enabled: true,
        });
      }
    }
    await this.store.updateSettings({ printers: list });
    this.printers.reload();
    this.emitToRenderer('printers:changed', { type: 'cloud-sync' });
    return { devices, printers: this.printers.list() };
  }

  // ---------------------------------------------------------------- 预设保护

  /**
   * 快造用户预设的体检 + 备份状态。
   * 顺带说明为什么这些预设「很容易不见」：快造默认不同步用户预设（配置里
   * sync_user_preset=false），云端没有副本，本机这一份是唯一的一份。
   */
  u1PresetHealth() {
    let health;
    try { health = this.presetguard.health(); }
    catch (e) { return { ok: false, error: e.message }; }
    const backups = this.presetguard.list().slice(0, 10).map((b) => ({
      id: b.id, at: b.at, reason: b.reason, files: b.files, bytes: b.bytes, counts: b.counts,
    }));
    return {
      ok: true,
      counts: health.counts,
      broken: health.broken,
      presets: health.presets,
      foreign: health.foreign,
      userRoot: this.orcapresets.userRoots()[0] || '',
      backupRoot: this.presetguard.backupRoot(),
      backups,
      latest: backups[0] || null,
      // 快造云端到底同不同步用户预设，直接读它的配置，别猜
      cloudSync: this._orcaUserPresetSync(),
    };
  }

  /** 读 Snapmaker_Orca.conf 里的 sync_user_preset 开关（配置是带 # 注释的 JSON） */
  _orcaUserPresetSync() {
    const dirs = [];
    if (process.env.APPDATA) {
      dirs.push(path.join(process.env.APPDATA, 'Snapmaker_Orca', 'Snapmaker_Orca.conf'));
      dirs.push(path.join(process.env.APPDATA, 'SnapmakerOrca', 'SnapmakerOrca.conf'));
    }
    for (const f of dirs) {
      let txt = '';
      try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
      const m = /"sync_user_preset"\s*:\s*(true|false)/i.exec(txt);
      if (m) return { known: true, enabled: m[1].toLowerCase() === 'true', confPath: f };
    }
    return { known: false, enabled: false, confPath: '' };
  }

  u1PresetSnapshot() { return this.presetguard.snapshot({ reason: '手动备份', force: true }); }
  u1PresetRestore(id) {
    const r = this.presetguard.restore(id);
    this.orcapresets.invalidate();
    return r;
  }

  /**
   * 启动时跑一次：内容变了就留快照；数量比上次少就提示用户。
   * 失败一律吞掉——这只是保险，不能影响启动。
   */
  async u1PresetAutoCheck() {
    try {
      const r = this.presetguard.autoSnapshot();
      if (r && r.message) {
        this.emitToRenderer('app:toast', { type: 'warn', message: r.message, duration: 8000 });
      }
      return r;
    } catch (_) { return null; }
  }

  // ---------------------------------------------------------------- 文件关联

  /**
   * 读一个注册表键的默认值。
   * 注意：reg.exe 按控制台代码页输出，返回值里的中文值名会乱码，
   * 但我们只取 REG_SZ 之后的内容（路径是 ASCII），所以按 latin1 读更稳。
   */
  _regDefault(key) {
    try {
      const buf = require('child_process').execFileSync('reg', ['query', key, '/ve'],
        { windowsHide: true, timeout: 4000, maxBuffer: 32 * 1024 * 1024 });
      const out = buf.toString('latin1');
      const m = /REG_SZ\s+(.+?)\s*$/m.exec(out);
      return m ? m[1].trim() : '';
    } catch (_) { return ''; }
  }

  /** 列出一个键下面的子键名（注册表里真实存在的名字，可能带空格） */
  _regSubKeys(key) {
    try {
      const buf = require('child_process').execFileSync('reg', ['query', key],
        { windowsHide: true, timeout: 4000, maxBuffer: 32 * 1024 * 1024 });
      const out = buf.toString('latin1');
      const prefix = key.replace(/^[^\\]+\\/, '').toLowerCase();
      const names = [];
      for (const line of out.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || !/^HKEY_/i.test(t)) continue;
        const rest = t.replace(/^HKEY_[A-Z_]+\\/i, '');
        if (rest.toLowerCase() === prefix) continue;          // 键自身
        if (!rest.toLowerCase().startsWith(prefix + '\\')) continue;
        const tail = rest.slice(prefix.length + 1);
        if (tail && !tail.includes('\\')) names.push(tail);
      }
      return names;
    } catch (_) { return []; }
  }

  /**
   * 解析一个 ProgId 的打开命令。HKCR 是合并视图，但遇到「孤儿 ProgId」时
   * HKCR 查不到而 HKCU/HKLM 里其实有 —— 所以三级都试。
   */
  _progIdCommand(progId) {
    const pid = String(progId || '');
    if (!pid) return '';
    for (const root of ['HKCR', 'HKCU\\SOFTWARE\\Classes', 'HKLM\\SOFTWARE\\Classes']) {
      const v = this._regDefault(root + '\\' + pid + '\\shell\\open\\command');
      if (v) return v;
    }
    return '';
  }

  /**
   * `.3mf` 现在双击会用谁打开。
   *
   * 实测本机有个很坑的情况：Bambu Studio 注册的 ProgId 名字**前面多一个空格**
   * （`" Bambu.Studio.1"`，长度 15），而 `.3mf` 的默认值写的是不带空格的
   * `Bambu.Studio.1` —— 指向一个不存在的壳。于是双击解析不出程序，
   * Windows 只能弹「打开方式」，列表里最近用过的是原版 OrcaSlicer，
   * 用户就以为「默认被 Orca 抢了」。
   */
  fileAssocReport() {
    // 缓存 3 秒：设置页一次渲染会连着问诊断/修复/复核，每次都枚举注册表太亏
    const now = Date.now();
    if (this._assocCache && now - this._assocCacheAt < 3000) return this._assocCache;
    const ext = '.3mf';
    const out = {
      ext,
      defaultProgId: '',
      defaultCommand: '',
      defaultExe: '',
      defaultExists: false,
      userChoice: '',
      candidates: [],
      problems: [],
      suggestions: [],
    };

    out.defaultProgId = this._regDefault('HKCR\\' + ext);
    out.userChoice = this._regDefault('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + ext + '\\UserChoice\\ProgId')
      || this._regDefault('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + ext + '\\UserChoice');
    out.defaultCommand = this._progIdCommand(out.defaultProgId);
    const m = /"([^"]+\.exe)"/i.exec(out.defaultCommand);
    out.defaultExe = m ? m[1] : '';
    out.defaultExists = !!out.defaultExe && fs.existsSync(out.defaultExe);

    // ProgId 名字带空格的情况：找 HKCU/HKLM 下「去掉首尾空格后相同」的键
    if (out.defaultProgId && !out.defaultCommand) {
      for (const root of ['HKCU\\SOFTWARE\\Classes', 'HKLM\\SOFTWARE\\Classes']) {
        const near = this._regSubKeys(root)
          .find((n) => n !== out.defaultProgId && n.trim() === out.defaultProgId.trim());
        if (near) {
          // near 就是真正的 ProgId（比如 " Bambu.Studio.1"，带前导空格），直接解析它
          const cmd = this._progIdCommand(near);
          if (cmd) {
            out.problems.push({
              code: 'progid-dangling',
              message: '.3mf 指向的 ' + out.defaultProgId + ' 并不存在；真正的 ProgId 名字里'
                + '多了空格（"' + near + '"）。所以双击 .3mf 解析不出程序，会弹「打开方式」。',
              fixProgId: near,
              fixRoot: root.split('\\')[0],
            });
            break;
          }
        }
      }
    }

    // 打开方式候选
    const progIds = this._regSubKeys('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + ext + '\\OpenWithProgids');
    for (const pid of progIds) {
      const cmd = this._progIdCommand(pid);
      const mm = /"([^"]+\.exe)"/i.exec(cmd);
      const exe = mm ? mm[1] : '';
      out.candidates.push({
        progId: pid,
        exe,
        name: exe ? path.basename(exe) : (pid || '(无命令)'),
        exists: !!exe && fs.existsSync(exe),
        isStoreOrca: /orca-slicer\.exe$/i.test(exe) && /WindowsApps/i.test(exe),
      });
    }
    // 「打开方式」最近使用列表（Windows 按 MRU 排序）
    for (const exe of this._openWithList(ext)) {
      if (out.candidates.some((c) => c.exe && path.basename(c.exe).toLowerCase() === exe.toLowerCase())) continue;
      const found = this._findSlicerExe(exe);
      out.candidates.push({
        progId: '',
        exe: found,
        name: exe,
        // 只对「切片软件里能定位到路径、但文件没了」判红；系统程序（msedge 之类）解析不到路径不算问题
        exists: found ? fs.existsSync(found) : null,
        isStoreOrca: /orca-slicer\.exe$/i.test(exe) && /WindowsApps/i.test(found || ''),
      });
    }

    const storeOrca = out.candidates.find((c) => c.isStoreOrca);
    if (storeOrca) {
      out.problems.push({
        code: 'store-orca',
        message: '「打开方式」里挂着 Microsoft Store 版 OrcaSlicer（' + storeOrca.exe
          + '），它不是快造，而且启动即崩溃。',
      });
    }
    if (out.defaultProgId && !out.defaultCommand && !out.problems.some((p) => p.code === 'progid-dangling')) {
      out.problems.push({
        code: 'broken-progid',
        message: '默认关联 ' + out.defaultProgId + ' 没有对应的打开命令，双击可能没反应或弹「打开方式」。',
      });
    }

    // 能一键修的目标：优先已配置的切片软件
    const slicers = this.slicer.list().filter((s) => s.enabled !== false && s.exePath);
    for (const s of slicers) {
      out.suggestions.push({ key: s.name, label: '用 ' + s.name + ' 打开', exePath: s.exePath });
    }
    this._assocCache = out;
    this._assocCacheAt = Date.now();
    return out;
  }

  _openWithList(ext) {
    const out = [];
    const base = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + ext + '\\OpenWithList';
    try {
      const buf = require('child_process').execFileSync('reg', ['query', base],
        { windowsHide: true, timeout: 4000 });
      for (const line of buf.toString('latin1').split(/\r?\n/)) {
        const m = /^\s+([a-h])\s+REG_SZ\s+(.+?)\s*$/i.exec(line);
        if (m) out.push(m[2].trim());
      }
    } catch (_) { /* 没有候选 */ }
    return out;
  }

  /** 从名字猜出真正的 exe 路径（OpenWithList 只存文件名） */
  _findSlicerExe(basename) {
    const want = String(basename || '').toLowerCase();
    if (!want) return '';
    for (const s of this.slicer.list()) {
      if (path.basename(String(s.exePath || '')).toLowerCase() === want) return s.exePath;
    }
    return '';
  }

  /**
   * 一键修 `.3mf` 关联。
   * Windows 的 UserChoice 有防篡改哈希，程序写不进去 —— 但删掉它可以回到「没有显式选择」，
   * 此时 HKCU\Software\Classes\.3mf 的默认值生效，这是能可靠改的。
   *
   * @param {'bambu'|'snapmaker'|'fix'|{exePath,name}} target
   */
  fileAssocRepair(target) {
    this._assocCache = null;
    const ext = '.3mf';
    let exePath = '';
    let name = '';
    if (target && typeof target === 'object' && target.exePath) {
      exePath = String(target.exePath);
      name = String(target.name || path.basename(exePath, path.extname(exePath)));
    } else if (target === 'bambu') {
      const sl = this.slicer.list().find((s) => /bambu/i.test(s.name));
      exePath = sl ? sl.exePath : '';
      name = sl ? sl.name : 'Bambu Studio';
    } else if (target === 'snapmaker') {
      const sl = this.slicer.list().find((s) => /snapmaker|快造/i.test(s.name));
      exePath = sl ? sl.exePath : '';
      name = sl ? sl.name : '快造 Orca';
    } else {
      return this.fileAssocRepairFixDangling();
    }
    if (!exePath) throw new Error('没有找到对应的切片软件，请先在设置里添加');
    if (!fs.existsSync(exePath)) throw new Error('程序不存在：' + exePath);
    return this._writeAssoc(ext, exePath, name);
  }

  /** 修「默认值指向不存在 ProgId」：把 .3mf 指回真实存在的那个 ProgId */
  fileAssocRepairFixDangling() {
    this._assocCache = null;
    const rep = this.fileAssocReport();
    const p = (rep.problems || []).find((x) => x.code === 'progid-dangling');
    if (!p || !p.fixProgId) return { ok: false, message: '没有发现需要修的孤儿 ProgId' };
    const base = p.fixRoot + '\\SOFTWARE\\Classes';
    // 用 reg add 把默认值指到真实存在（带空格）的 ProgId
    require('child_process').execFileSync('reg', ['add', base + '\\.3mf', '/ve', '/t', 'REG_SZ',
      '/d', p.fixProgId, '/f'], { windowsHide: true, timeout: 5000 });
    return { ok: true, message: '已把 .3mf 指回 "' + p.fixProgId + '"', progId: p.fixProgId };
  }

  _writeAssoc(ext, exePath, name) {
    const cp = require('child_process');
    const run = (args) => cp.execFileSync('reg', args, { windowsHide: true, timeout: 5000 });
    const progId = String(name).replace(/[^A-Za-z0-9]+/g, '') + '.3mf';
    const cls = 'HKCU\\SOFTWARE\\Classes\\' + progId;
    run(['add', cls, '/ve', '/t', 'REG_SZ', '/d', name + ' 项目', '/f']);
    run(['add', cls + '\\DefaultIcon', '/ve', '/t', 'REG_SZ', '/d', '"' + exePath + '",0', '/f']);
    run(['add', cls + '\\shell\\open\\command', '/ve', '/t', 'REG_SZ',
      '/d', '"' + exePath + '" "%1"', '/f']);
    // 让 .3mf 指到这个新 ProgId
    run(['add', 'HKCU\\SOFTWARE\\Classes\\' + ext, '/ve', '/t', 'REG_SZ', '/d', progId, '/f']);
    // 有 UserChoice 会盖过上面的设置；删掉它，回到「无显式选择」才能生效
    let userChoiceRemoved = false;
    try {
      run(['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + ext + '\\UserChoice', '/f']);
      userChoiceRemoved = true;
    } catch (_) { /* 本来就没有 */ }
    // 顺带把最近使用记录清空，避免旧的（已卸载的）程序排在第一
    try {
      run(['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + ext + '\\OpenWithList', '/f']);
    } catch (_) { /* 忽略 */ }
    return { ok: true, progId, exePath, userChoiceRemoved, message: '已把 .3mf 交给 ' + name };
  }

  /** 打开 Windows 的「默认应用」页（改 .3mf 默认程序只能由用户在那里点） */
  async fileAssocOpenSettings() {
    const { shell } = require('electron');
    try { await shell.openExternal('ms-settings:defaultapps'); } catch (_) { /* 忽略 */ }
    return true;
  }

  /**
   * 打开模型：
   *   bambu                —— 原文件直接交给 Bambu Studio，不做转换
   *   orca-official-direct —— 原文件直接交给官方 OrcaSlicer，不做转换
   *   creality-clean       —— 剥离拓竹机型配置头并转为目标创想机型后交给 Creality Print
   *   snapmaker            —— 先转成 U1 工程，再交给快造 Orca（自带完整 U1 预设）
   *   orca-official        —— 先转成 U1 工程，再交给官方 OrcaSlicer，并附预设体检结果
   */
  async openWith(ids, which = 'bambu') {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!list.length) throw new Error('没有选中模型');
    const mode = which === 'snapmaker' ? 'snapmaker'
      : (which === 'orca-official' ? 'orca-official'
      : (which === 'orca-official-direct' ? 'orca-official-direct'
      : (which === 'creality-clean' ? 'creality-clean' : 'bambu')));

    // GLB 文件仅支持用拓竹（Bambu Studio）打开
    const hasGlb = list.some((id) => {
      const rec = this.library.get(id);
      return rec && /\.glb$/i.test(String(rec.path || rec.fileName || ''));
    });
    if (hasGlb && mode !== 'bambu') {
      throw new Error('GLB 文件仅支持使用拓竹（Bambu Studio）打开');
    }

    // 两条「原文件直接打开」：拓竹 / 官方 Orca，都不转换
    if (mode === 'bambu' || mode === 'orca-official-direct') {
      const hint = mode === 'bambu' ? 'bambu' : 'orca-official';
      const sl = await this._slicerByHint(hint);
      const r = await this.slicer.open(list, { slicer: sl });
      await this._persistSlicer(sl, r.launched.length > 0);
      return {
        mode, launched: r.launched, failed: r.failed,
        converted: [], slicerName: sl.name, presetWarning: '',
      };
    }

    // 创想三维自动转目标机型（默认 SPARKX i7 0.4 nozzle）：保留几何、分盘与多色涂色
    if (mode === 'creality-clean') {
      const sl = await this._slicerByHint('creality');
      const converted = [];
      const failedConv = [];
      for (const id of list) {
        const rec = this.library.get(id);
        if (!rec) { failedConv.push({ id, error: '找不到该模型' }); continue; }
        const p = String(rec.path || '');
        if (/\.(stl|stp|step)$/i.test(p)) {
          converted.push({ id, srcPath: p, outPath: p, native: true, cached: true });
          continue;
        }
        if (!/\.3mf$/i.test(p)) { failedConv.push({ id, error: '不是 .3mf、.stl 或 .stp/.step 文件' }); continue; }
        try {
          const r = this.creality.convert(p, { crealityExePath: sl.exePath });
          converted.push({ id, srcPath: p, outPath: r.outPath, cached: !!r.cached, native: !!r.native });
        } catch (e) {
          failedConv.push({ id, error: e.message });
        }
      }
      if (!converted.length) {
        throw new Error(failedConv[0] ? failedConv[0].error : '处理失败');
      }
      const r = await this.slicer.openPaths(converted.map((c) => c.outPath), { slicer: sl });
      await this._persistSlicer(sl, r.launched.length > 0);
      for (const c of converted) {
        if (r.launched.includes(c.outPath)) {
          try { await this.library.markOpened(c.id); } catch (_) { /* 单条失败不影响 */ }
        }
      }
      return {
        mode,
        launched: converted.filter((c) => r.launched.includes(c.outPath)).map((c) => c.id),
        failed: failedConv.concat(r.failed.map((f) => ({ error: f.error, path: f.path }))),
        converted,
        slicerName: sl.name,
        presetWarning: '',
      };
    }

    const sl = await this._slicerByHint(mode === 'orca-official' ? 'orca-official' : 'snapmaker');
    // 官方 Orca 缺 U1 预设时不会报错，但床尺寸会退回 200×200 —— 必须在打开前说清楚
    let presetWarning = '';
    if (mode === 'orca-official' && !this.u1PresetForOrca(sl.exePath).ok) {
      presetWarning = '官方 Orca 缺少 U1 完整机器预设：切片前请先在 Orca 的「浏览共享配置文件」里安装 Snapmaker U1 配置，'
        + '否则床尺寸会退回 200×200。';
    }
    const converted = [];
    const failedConv = [];
    for (const id of list) {
      const rec = this.library.get(id);
      if (!rec) { failedConv.push({ id, error: '找不到该模型' }); continue; }
      const p = String(rec.path || '');
      // STL / STEP 原生被拓竹 / 快造 Orca / 官方 Orca 直接支持，不需要走 U1 3MF 转换
      if (/\.(stl|stp|step)$/i.test(p)) {
        converted.push({ id, srcPath: p, outPath: p, native: true, cached: true, report: null });
        continue;
      }
      if (!/\.3mf$/i.test(p)) { failedConv.push({ id, error: '不是 .3mf、.stl 或 .stp/.step 文件' }); continue; }
      // 本来就是快造的项目文件，直接开原文件，没必要再转一遍
      if (this.u1.isAlreadyU1(p)) {
        converted.push({ id, srcPath: p, outPath: p, native: true, cached: true, report: null });
        continue;
      }
      try {
        const r = await this.u1.convert(p);
        converted.push({ id, srcPath: p, outPath: r.outPath, cached: !!r.cached, report: r.report });
      } catch (e) {
        failedConv.push({ id, error: e.message });
      }
    }
    if (!converted.length) {
      throw new Error(failedConv[0] ? failedConv[0].error : '转换失败');
    }

    const r = await this.slicer.openPaths(converted.map((c) => c.outPath), { slicer: sl });
    await this._persistSlicer(sl, r.launched.length > 0);
    for (const c of converted) {
      if (r.launched.includes(c.outPath)) {
        try { await this.library.markOpened(c.id); } catch (_) { /* 单条失败不影响 */ }
      }
    }
    return {
      mode,
      launched: converted.filter((c) => r.launched.includes(c.outPath)).map((c) => c.id),
      failed: failedConv.concat(r.failed.map((f) => ({ error: f.error, path: f.path }))),
      converted,
      slicerName: sl.name,
      presetWarning,
    };
  }

  // ---------------------------------------------------------------- 整理 · B 隔离区 / C 智能合并 / A 几何指纹

  /** 回执匹配用的模型列表：别名、失效、已隔离的都不参与（否则合并后同名副本会让「唯一匹配」失效） */
  _liveModels() {
    const models = (this.store.getLibrary() || {}).models || {};
    return Object.values(models).filter((m) => m && !m.aliasOf && m.status !== 'missing' && m.status !== 'quarantined');
  }

  /**
   * 把一个文件移入系统回收站。Electron 优先，失败再走切片服务的备用回收站实现。
   * 两层错误都带回来，界面才能说清「为什么没移走」，而不是只写「移入回收站失败」。
   * @returns {Promise<{ok:Boolean, error?:String}>}
   */
  async _trashFile(target) {
    const p = String(target || '');
    if (!p) return { ok: false, error: '文件路径为空' };
    if (!fs.existsSync(p)) return { ok: false, error: '文件已不存在' };
    let first = '';
    if (shell && typeof shell.trashItem === 'function') {
      try {
        await shell.trashItem(p);
        return { ok: true };
      } catch (e) {
        first = (e && e.message) || String(e);
      }
    } else {
      first = '当前环境没有系统回收站接口';
    }
    let second = '';
    try {
      const r = await this.slicer.trash([p]);
      if ((r.ok || []).includes(p)) return { ok: true };
      second = ((r.failed || [])[0] || {}).error || '备用回收站操作未成功';
    } catch (e2) {
      second = (e2 && e2.message) || String(e2);
    }
    return { ok: false, error: first + (second ? '；备用方式：' + second : '') };
  }

  /**
   * 把记录移入系统回收站（Electron shell 优先，退回 PowerShell），成功后才移出索引。
   * 重复文件视图、隔离区共用这一处。
   */
  async trashIds(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    const ok = [], failed = [];
    let bytes = 0;
    for (const id of list) {
      const rec = this.library.get(id);
      if (!rec) { failed.push({ id, error: '索引中找不到该模型' }); continue; }
      const r = await this._trashFile(rec.path);
      if (r.ok) { ok.push(id); bytes += Number(rec.size) || 0; }
      else failed.push({ id, error: '移入回收站失败：' + r.error });
    }
    if (ok.length) {
      try { this.snapshot(ok); } catch (_) { /* 忽略 */ }
      await this.library.remove(ok);
    }
    return { ok, failed, bytes };
  }

  _quarantineDir() {
    const s = (this.store.getSettings() || {}).quarantine || {};
    const d = String(s.dir || '').trim();
    return d || path.join(cpaths.getDataDir(), 'quarantine');
  }

  brokenList() {
    return quarantine.brokenItems(this.store.getLibrary());
  }

  /** 重新解析：文件被手动替换 / 修好之后用。成功则清除坏文件标记并刷新元数据与缩略图。 */
  async brokenRetry(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    const ok = [], still = [], missing = [];
    for (const id of list) {
      const rec = this.library.get(id);
      if (!rec) { still.push({ id, error: '找不到该模型' }); continue; }
      if (!fs.existsSync(rec.path)) {
        missing.push(id);
        await this.store.updateLibrary((lib) => {
          const r = lib.models[id];
          if (r) { r.status = 'missing'; r.missingSince = U.now(); r.updatedAt = U.now(); }
        }, 'broken-retry');
        continue;
      }
      const p = await parse3mf(rec.path, { withThumbnail: true });
      const kind = quarantine.brokenKindOf(p, rec.path);
      if (p.ok !== true || kind) {
        still.push({ id, kind, error: p.ok === true ? (quarantine.BROKEN_MESSAGES[kind] || '文件结构异常') : p.error });
      }
      let thumbFile = null;
      if (p.ok === true && !kind) {
        try { thumbFile = await this.thumbs.ensureFor(rec, { force: true, parseResult: p }); } catch (_) { thumbFile = null; }
      }
      let hash = rec.hash;
      if (p.ok === true) { try { hash = await U.hashFile(rec.path); } catch (_) { /* 保留旧值 */ } }
      await this.store.updateLibrary((lib) => {
        const r = lib.models[id];
        if (!r) return;
        const now = U.now();
        r.updatedAt = now;
        if (p.ok === true && !kind) {
          r.parseError = null;
          r.parseErrorKind = null;
          r.meta = p.meta;
          r.thumbSource = p.thumbnail ? p.thumbnail.entry : null;
          if (thumbFile) r.thumbnail = thumbFile;
          r.hash = hash;
          ok.push(id);
        } else {
          r.parseError = p.ok === true ? (quarantine.BROKEN_MESSAGES[kind] || '文件结构异常') : (p.error || '解析 3MF 失败');
          r.parseErrorKind = kind || 'unknown';
        }
      }, 'broken-retry');
    }
    if (ok.length) {
      await this.store.updateLibrary((lib) => { duplicates.annotate(lib); }, 'broken-retry');
    }
    return { ok, still, missing };
  }

  /**
   * 尝试修复：永远输出到新文件，原文件不动。
   * replace=true 时才替换：原文件先改名为 <名字>.broken.bak（同目录、非 .3mf 后缀，不会被重新扫描），再让修复版顶上。
   */
  async brokenRepair(id, opts = {}) {
    const rec = this.library.get(id);
    if (!rec) throw new Error('找不到该模型');
    if (!fs.existsSync(rec.path)) throw new Error('文件已不存在：' + rec.path);
    if (rec.status === 'quarantined') throw new Error('文件在隔离区里，请先移回原处再修复');
    const diag = quarantine.diagnose3mf(rec.path);
    const outPath = rec.path.replace(/\.3mf$/i, '.repaired.3mf');
    const r = quarantine.repair3mf(rec.path, outPath, diag);
    const result = { ok: true, outPath: r.outPath, skipped: r.skipped, injected: r.injected, replaced: false, backupPath: '' };
    if (opts.replace) {
      const backup = rec.path.replace(/\.3mf$/i, '.broken.bak');
      fs.renameSync(rec.path, quarantine.uniqueSuffix(backup));
      fs.renameSync(r.outPath, rec.path);
      result.replaced = true;
      result.backupPath = backup;
      result.outPath = rec.path;
      const retry = await this.brokenRetry([id]);
      if (!retry.ok.includes(id)) {
        // 修复版竟然解析不了：把原文件放回去，别让用户两头落空
        try { fs.renameSync(rec.path, r.outPath); fs.renameSync(backup, rec.path); } catch (_) { /* 尽力回滚 */ }
        result.replaced = false;
        result.outPath = r.outPath;
        throw new Error('修复版仍然无法读取，已把原文件放回去。修复产物保留在：' + r.outPath);
      }
    }
    return result;
  }

  /** 移入隔离区：文件挪到隔离目录，记录跟着走；之后不出现在普通视图，也不会被判成失效 */
  async brokenQuarantine(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    const dir = this._quarantineDir();
    const ok = [], failed = [];
    const moves = [];
    for (const id of list) {
      const rec = this.library.get(id);
      if (!rec) { failed.push({ id, error: '找不到该模型' }); continue; }
      if (rec.status === 'quarantined') { ok.push(id); continue; }
      if (!fs.existsSync(rec.path)) { failed.push({ id, error: '文件已不存在' }); continue; }
      try {
        const dst = quarantine.moveFile(rec.path, path.join(dir, rec.fileName || path.basename(rec.path)));
        moves.push({ id, from: rec.path, to: dst });
        ok.push(id);
      } catch (e) {
        failed.push({ id, error: '移动失败：' + e.message });
      }
    }
    if (moves.length) {
      try { this.snapshot(moves.map((m) => m.id)); } catch (_) { /* 忽略 */ }
      await this.store.updateLibrary((lib) => {
        const now = U.now();
        for (const m of moves) {
          const r = lib.models[m.id];
          if (!r) continue;
          r.origPath = r.origPath || m.from;
          r.path = m.to;
          r.status = 'quarantined';
          r.quarantinedAt = now;
          r.relativePath = null;
          r.updatedAt = now;
        }
        duplicates.annotate(lib);
      }, 'broken-quarantine');
    }
    return { ok, failed, dir };
  }

  /** 从隔离区移回原处 */
  async brokenRestore(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    const ok = [], failed = [];
    const moves = [];
    const settings = this.store.getSettings() || {};
    for (const id of list) {
      const rec = this.library.get(id);
      if (!rec) { failed.push({ id, error: '找不到该模型' }); continue; }
      if (rec.status !== 'quarantined') { ok.push(id); continue; }
      const target = rec.origPath;
      if (!target) { failed.push({ id, error: '没有记录原来的位置，无法移回' }); continue; }
      if (!fs.existsSync(rec.path)) { failed.push({ id, error: '隔离区里的文件已不存在' }); continue; }
      try {
        const dst = quarantine.moveFile(rec.path, target);
        moves.push({ id, to: dst });
        ok.push(id);
      } catch (e) {
        failed.push({ id, error: '移回失败：' + e.message });
      }
    }
    if (moves.length) {
      try { this.snapshot(moves.map((m) => m.id)); } catch (_) { /* 忽略 */ }
      await this.store.updateLibrary((lib) => {
        const now = U.now();
        for (const m of moves) {
          const r = lib.models[m.id];
          if (!r) continue;
          r.path = m.to;
          r.status = 'ok';
          r.quarantinedAt = null;
          delete r.origPath;
          r.updatedAt = now;
          const st = fs.existsSync(m.to) ? fs.statSync(m.to) : null;
          if (st) { r.size = st.size; r.mtime = Math.round(st.mtimeMs); }
          // 相对路径：沿用监控目录的口径
          const folders = Array.isArray(settings.folders) ? settings.folders : [];
          const f = folders.find((x) => x && x.path && U.pathKey(m.to).startsWith(U.pathKey(x.path)));
          r.relativePath = f ? path.relative(U.normalizePath(f.path), m.to) : path.basename(m.to);
        }
        duplicates.annotate(lib);
      }, 'broken-restore');
    }
    return { ok, failed };
  }

  async brokenForget(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    try { this.snapshot(list); } catch (_) { /* 忽略 */ }
    return this.library.remove(list);
  }

  // ---- A · 同款变体（按缩略图比对） ----

  shapeEnabled() {
    const s = (this.store.getSettings() || {}).scan || {};
    return s.shapePrint !== false;
  }

  /** 有真实缩略图、能参与同款比对的模型；占位 SVG 不参与，避免空图互聚。 */
  _variantModels() {
    const models = (this.store.getLibrary() || {}).models || {};
    return Object.values(models).filter((r) => r
      && !r.aliasOf
      && r.thumbnail
      && !/\.svg$/i.test(String(r.thumbnail))
      && r.status !== 'missing'
      && r.status !== 'quarantined'
      && !r.parseErrorKind);
  }

  /** 缩略图文件路径（只读缩略图，不动模型文件） */
  _thumbPath(rec) {
    try { return this.thumbs.getPath(rec.thumbnail); } catch (_) { return null; }
  }

  /** 当前缩略图对应的字节指纹；换过缩略图就视为过期 */
  _thumbSigCurrent(rec) {
    const it = this._thumbSigs.get(rec.id);
    return it && it.file === rec.thumbnail ? it.sig : null;
  }

  /** 还没算过缩略图字节指纹的模型（force 时全部重算，包括上次读取失败的） */
  _shapeTargets(force) {
    const models = this._variantModels();
    return models.filter((r) => force || (!this._thumbSigCurrent(r) && !this._thumbFailed.has(r.id)));
  }

  shapeStatus() {
    const models = this._variantModels();
    const hashed = models.filter((r) => !!this._thumbSigCurrent(r)).length;
    const failed = models.filter((r) => !this._thumbSigCurrent(r) && this._thumbFailed.has(r.id)).length;
    return {
      total: models.length,
      hashed,
      failed,
      pending: models.length - hashed - failed,
      running: !!this._shapeRunning,
      enabled: this.shapeEnabled(),
      mode: 'thumbnail',
    };
  }

  scheduleShapeRun(delayMs) {
    if (this._shapeTimer) clearTimeout(this._shapeTimer);
    this._shapeTimer = setTimeout(() => {
      this._shapeTimer = null;
      try { this.shapeRun({}); } catch (_) { /* 忽略 */ }
    }, Math.max(500, Number(delayMs) || 1500));
    if (this._shapeTimer.unref) this._shapeTimer.unref();
  }

  /** 后台读取缩略图字节指纹，再按缩略图重算同款变体。同一时刻只跑一个。 */
  shapeRun({ force = false } = {}) {
    if (this._shapeRunning) return { started: false, reason: '正在比对缩略图' };
    const targets = this._shapeTargets(!!force);
    if (!targets.length) {
      // 指纹都在：直接按现有缩略图重算分组（扫描刚结束、或用户手动点刷新）
      this._annotateThumbVariants().catch(() => {});
      return { started: false, reason: '没有需要检查的缩略图', pending: 0 };
    }
    this._shapeRunning = true;
    this._shapeStop = false;
    let done = 0;
    let failed = 0;
    const total = targets.length;
    setImmediate(async () => {
      const fsp = fs.promises;
      for (const rec of targets) {
        if (this._shapeStop) break;
        const file = this._thumbPath(rec);
        try {
          if (!file) throw new Error('缩略图路径无效');
          const buf = await fsp.readFile(file);
          const sig = crypto.createHash('sha1').update(buf).digest('hex');
          this._thumbSigs.set(rec.id, { file: rec.thumbnail, sig });
          this._thumbFailed.delete(rec.id);
          done++;
        } catch (_) {
          this._thumbSigs.delete(rec.id);
          this._thumbFailed.add(rec.id);
          failed++;
        }
        // 让出事件循环，别把界面卡住
        await new Promise((r) => setImmediate(r));
      }
      const out = await this._annotateThumbVariants();
      this._shapeRunning = false;
      const stopped = this._shapeStop;
      if (!stopped) {
        this.emitToRenderer('app:toast', {
          type: 'info',
          message: '缩略图比对完成：检查 ' + done + ' 个模型' + (failed ? '，' + failed + ' 个没有可用缩略图已跳过' : '')
            + (out && out.groups ? '，发现 ' + out.groups + ' 组同款变体' : ''),
          duration: 5000,
        });
      }
    });
    return { started: true, pending: total };
  }

  shapeStop() {
    this._shapeStop = true;
    return { ok: true };
  }

  /** 按缩略图字节指纹重算「同款变体」并写回库。返回 { groups, members, checked }。 */
  async _annotateThumbVariants() {
    const models = this._variantModels();
    const hashes = {};
    for (const r of models) {
      const sig = this._thumbSigCurrent(r);
      if (sig) hashes[r.id] = sig;
    }
    let out = null;
    await this.store.updateLibrary((lib) => {
      try {
        duplicates.annotate(lib);
        out = thumbprint.annotate(lib, hashes);
      } catch (_) { out = null; }
    }, 'variants');
    return out;
  }

  // ---- C · 重复模型智能合并 ----

  mergePreview() {
    const lib = this.store.getLibrary();
    return { groups: merge.buildGroups(lib).map(merge.toClientGroup), summary: merge.summarize(lib) };
  }

  /**
   * selection: { [groupKey]: keepId }；opts.trash = true 时先把别名文件移入回收站。
   * 回收站一条失败一条：成功的降为「已回收」别名，失败的保持独立记录。
   */
  async mergeApply(selection = {}, opts = {}) {
    const plan = merge.planMerge(this.store.getLibrary(), selection || {});
    if (!plan.items.length) return { merged: 0, shadow: 0, trashed: 0, freedBytes: 0, failed: [], skipped: [] };
    try { this.snapshot(plan.aliasIds.concat(plan.keepIds)); } catch (_) { /* 忽略 */ }
    let outcome = null;
    if (opts.trash) {
      outcome = {};
      // plan.aliasIds 是 id 字符串数组，不是 {id} 对象；用错会在 outcome[undefined] 里记失败，
      // 导致「合并并移入回收站」整组 0 合并、文件也不动（2026-11-26 用户实测）。
      for (const id of plan.aliasIds) {
        const rec = this.library.get(id);
        if (!rec) { outcome[id] = { ok: false, error: '索引中找不到该模型' }; continue; }
        const r = await this._trashFile(rec.path);
        // 回收站不可用（常见于提权启动、杀毒软件拦截）时不把整组卡死：
        // 文件原地保留，记录仍降为副本，界面明确提示「文件未移动」。
        // 这样不会静默删文件，也不会出现「已合并 0 组」。
        outcome[id] = r.ok ? { ok: true } : { ok: false, shadow: true, error: r.error };
      }
    }
    let result = null;
    await this.store.updateLibrary((lib) => { result = merge.applyMergeInLibrary(lib, plan, outcome); }, 'dup-merge');
    return result;
  }

  aliasesOf(id) {
    return this.library.aliasesOf(id).map((r) => ({
      id: r.id, fileName: r.fileName || '', title: r.title || '', path: r.path || '', size: r.size,
      thumbnail: r.thumbnail || null, note: r.note || '', aliasState: r.aliasState || 'shadow', aliasAt: r.aliasAt || null,
    }));
  }

  async aliasDetach(ids) {
    const r = await this.library.detachAliases(ids);
    if (r.detached) {
      await this.store.updateLibrary((lib) => { duplicates.annotate(lib); }, 'alias-detach');
      // 解除副本后，这条记录可能重新符合「缩略图相同」，顺手并入同款变体
      await this._annotateThumbVariants().catch(() => {});
    }
    return r;
  }

  /** 检查 GitHub 最新正式版；不发请求队列，重复点击复用同一个 Promise */
  updateCheck() {
    return this.updater.check();
  }

  /** 下载并校验当前检查到的安装包；进度通过 update:progress 事件推送 */
  updateDownload() {
    return this.updater.download();
  }

  /** 启动独立助手：等本进程退出 → NSIS /S 覆盖安装 → 重新打开应用 */
  updateInstall() {
    return this.updater.install();
  }

  /**
   * 内置下载在部分网络下很慢，允许用户用浏览器/下载器下好安装包后直接指进来。
   * 仍然校验文件名、版本、大小与 GitHub 返回的 SHA-256。
   */
  updateUseLocalInstaller(filePath) {
    return this.updater.useLocalInstaller(filePath);
  }

  /** 在当前用户桌面创建快捷方式（绿色版、或快捷方式被误删时都能用） */
  async createDesktopShortcut() {
    const { app, shell } = require('electron');
    if (!app || !shell || typeof shell.writeShortcutLink !== 'function') {
      throw new Error('当前环境不支持创建快捷方式（仅 Windows 安装版/绿色版可用）');
    }
    const exePath = process.execPath;
    if (!fs.existsSync(exePath)) throw new Error('找不到当前程序文件，无法创建快捷方式');
    const name = (pkg.productName || '3MF模型管理器') + '.lnk';
    const desktop = app.getPath('desktop');
    const lnk = path.join(desktop, name);
    const opts = {
      target: exePath,
      cwd: path.dirname(exePath),
      description: 'PrintShelf · 本地 3MF 模型库',
      icon: exePath,
      iconIndex: 0,
    };
    // 开发模式（electron.exe 直接跑源码）时把应用目录作为参数带上，否则打开是空白壳
    if (process.defaultApp && process.argv[1]) {
      opts.args = '"' + path.resolve(process.argv[1]) + '"';
      opts.cwd = path.dirname(path.resolve(process.argv[1]));
    }
    const ok = shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'replace' : 'create', opts);
    if (!ok) throw new Error('创建桌面快捷方式失败，请检查桌面目录的写入权限');
    return { ok: true, path: lnk, dir: desktop };
  }

  // ---------------- 创意工坊（本地 + 云端广场） ----------------

  workshopList(opts = {}) {
    return {
      items: this.workshop.list(opts),
      stats: this.workshop.stats(),
      localCloudIds: this.workshop.allCloudIds(),
      authorProfile: this.workshop.getAuthorProfile(),
      cloudStatus: this.workshopCloud.status(),
      paramCatalog: listParamCatalog(),
      testTypes: TEST_TYPES,
      filamentTypes: FILAMENT_TYPES,
      presetTags: PRESET_TAGS,
    };
  }
  async workshopCreate(data) {
    const r = await this.workshop.create(data);
    this.emitToRenderer('workshop:changed', { action: 'create', id: r.id });
    return r;
  }
  async workshopUpdate(id, patch) {
    const r = await this.workshop.update(id, patch);
    this.emitToRenderer('workshop:changed', { action: 'update', id: r.id });
    return r;
  }
  async workshopRemove(id) {
    const r = await this.workshop.remove(id);
    this.emitToRenderer('workshop:changed', { action: 'remove', id });
    return r;
  }
  async workshopSaveImageFromFile(srcPath) {
    const fileName = await this.workshop.saveImageFromFile(srcPath);
    return { fileName };
  }
  async workshopSaveImageData(dataUrl) {
    const fileName = await this.workshop.saveImageFromDataUrl(dataUrl);
    return { fileName };
  }
  workshopInspect3mf(filePath) {
    // 优先沿用主模型库卡片当前展示的缩略图（如实拍封面/自定义封面），保证所见即所得
    let preferredCoverBuffer = null;
    try {
      const targetKey = U.pathKey(filePath);
      const models = (this.store && this.store.getLibrary && this.store.getLibrary().models) || {};
      const rec = Object.values(models).find((r) => r && r.path && U.pathKey(r.path) === targetKey);
      if (rec && rec.thumbnail && !/\.svg$/i.test(String(rec.thumbnail))) {
        const tp = this.thumbs && typeof this.thumbs.getPath === 'function' ? this.thumbs.getPath(rec.thumbnail) : null;
        if (tp && fs.existsSync(tp)) {
          const buf = fs.readFileSync(tp);
          if (buf && buf.length > 0 && buf.length <= 16 * 1024 * 1024) preferredCoverBuffer = buf;
        }
      }
    } catch (_) { /* 回退到 3MF 内提取 */ }
    return this.workshop.inspect3mfForCard(filePath, { preferredCoverBuffer });
  }
  workshopImportBenchmark(filePath) {
    return this.workshop.importBenchmarkModel(filePath);
  }
  async workshopOpenBenchmark(id) {
    const card = this.workshop.get(id);
    if (!card || card.kind !== 'benchmark' || !card.modelFile) {
      throw new Error('该测试件卡片未绑定 3MF 模型文件');
    }
    const p = this.workshop.getModelFilePath(card);
    if (!p || !fs.existsSync(p)) throw new Error('找不到测试件 3MF 文件');
    const r = await this.slicer.openPaths([p]);
    if (!r || !r.launched || !r.launched.length) {
      throw new Error((r && r.failed && r.failed[0] && r.failed[0].error) || '打开切片软件失败');
    }
    return r;
  }
  async workshopImportToFilaments(id) {
    const created = await this.workshop.importToFilaments(id);
    this.emitToRenderer('filaments:changed', { action: 'create', id: created.id });
    return created;
  }
  workshopExportPresetJson(id) {
    return this.workshop.exportPresetJson(id);
  }
  workshopListSlicerFilaments() {
    return this.workshop.listSlicerFilamentPresets();
  }
  async workshopApplyPresetTo3mf(id, src3mfPath, opts = {}) {
    const safeOpts = { openAfter: !!(opts && opts.openAfter) };
    const res = await this.workshop.applyPresetTo3mf(id, src3mfPath, {});
    if (this.scanner && typeof this.scanner.scanFiles === 'function') {
      await this.scanner.scanFiles([res.outPath]).catch(() => {});
    }
    let opened = false;
    let openError = '';
    if (safeOpts.openAfter && this.slicer && typeof this.slicer.openPaths === 'function') {
      try {
        const r = await this.slicer.openPaths([res.outPath]);
        opened = !!(r && r.launched && r.launched.length);
        if (!opened && r && r.failed && r.failed[0]) openError = r.failed[0].error || '';
      } catch (e) {
        openError = (e && e.message) ? e.message : String(e);
      }
    }
    return { ok: true, ...res, opened, openError };
  }
  async workshopApplyFilamentTo3mf(id, src3mfPath, opts = {}) {
    const safeOpts = {
      slotScope: (opts && opts.slotScope === 'all') ? 'all' : 'first',
      openAfter: !!(opts && opts.openAfter),
    };
    const res = await this.workshop.applyFilamentTo3mf(id, src3mfPath, { slotScope: safeOpts.slotScope });
    if (this.scanner && typeof this.scanner.scanFiles === 'function') {
      await this.scanner.scanFiles([res.outPath]).catch(() => {});
    }
    let opened = false;
    let openError = '';
    if (safeOpts.openAfter && this.slicer && typeof this.slicer.openPaths === 'function') {
      try {
        const r = await this.slicer.openPaths([res.outPath]);
        opened = !!(r && r.launched && r.launched.length);
        if (!opened && r && r.failed && r.failed[0]) openError = r.failed[0].error || '';
      } catch (e) {
        openError = (e && e.message) ? e.message : String(e);
      }
    }
    return { ok: true, ...res, opened, openError };
  }
  workshopExportPackage(id, outPath) {
    return this.workshop.exportCardPackage(id, outPath);
  }
  async workshopImportPackage(pkgPath) {
    const card = await this.workshop.importCardPackage(pkgPath);
    this.emitToRenderer('workshop:changed', { action: 'import', id: card.id });
    return card;
  }
  async workshopSetProfile(nickname) {
    const prof = this.workshop.getAuthorProfile();
    const trimmed = String(nickname == null ? '' : nickname).trim();
    if (!trimmed) {
      return this.workshop.setAuthorNickname(trimmed);
    }
    if (prof.nickname && trimmed === prof.nickname) {
      return prof;
    }
    // 若云端已配置，先做远端 ID 唯一性认领（同 deviceToken 改名会自动释放旧 ID 并保留名下卡片归属）
    await this.workshopCloud.claimIdentity(trimmed, prof.deviceToken);
    return this.workshop.setAuthorNickname(trimmed);
  }
  async workshopCloudConfig(patch) {
    if (patch && typeof patch === 'object') {
      const cur = ((this.store.getSettings() || {}).workshop) || {};
      const next = {
        ...cur,
        cloudUrl: patch.cloudUrl !== undefined ? String(patch.cloudUrl || '').trim() : (cur.cloudUrl || ''),
        cloudAnonKey: patch.cloudAnonKey !== undefined ? String(patch.cloudAnonKey || '').trim() : (cur.cloudAnonKey || ''),
      };
      await this.store.updateSettings({ workshop: next });
    }
    const cur = ((this.store.getSettings() || {}).workshop) || {};
    let schemaSql = '';
    try {
      const sqlFile = path.join(cpaths.getProjectRoot(), 'docs', 'workshop-supabase-schema.sql');
      if (fs.existsSync(sqlFile)) schemaSql = fs.readFileSync(sqlFile, 'utf8');
    } catch (_) { /* ignore */ }
    return {
      cloudUrl: cur.cloudUrl || '',
      cloudAnonKey: cur.cloudAnonKey || '',
      status: this.workshopCloud.status(),
      schemaSql,
    };
  }
  workshopCloudTest() { return this.workshopCloud.testConnection(); }
  workshopCloudList(opts = {}) { return this.workshopCloud.list(opts); }
  workshopCloudListMine() {
    const prof = this.workshop.getAuthorProfile();
    return this.workshopCloud.listMine(prof.deviceToken);
  }
  async workshopCloudDeleteOwn(cloudId) {
    const prof = this.workshop.getAuthorProfile();
    const res = await this.workshopCloud.deleteOwn(cloudId, prof.deviceToken);
    if (res && res.ok) {
      // 仅解除本地卡片的已上传标记，保留用户本地预设备份
      const localMatch = this.workshop.findByCloudId(cloudId);
      if (localMatch && localMatch.id) {
        await this.workshop.update(localMatch.id, { cloudId: null }).catch(() => {});
      }
      this.emitToRenderer('workshop:changed', { action: 'cloud-delete-own', cloudId: String(cloudId) });
    }
    return res;
  }
  async workshopCloudPublish(id) {
    const card = this.workshop.get(id);
    if (!card) throw new Error('找不到要上传的本地卡片');
    const r = await this.workshopCloud.publish(card, this.workshop);
    this.emitToRenderer('workshop:changed', { action: 'publish', id, cloudId: r.cloudId });
    return r;
  }
  async workshopCloudDownload(cloudCard) {
    const saved = await this.workshopCloud.download(cloudCard, this.workshop);
    this.emitToRenderer('workshop:changed', { action: 'download', id: saved.id });
    return saved;
  }
  async workshopCloudImportById(cloudId) {
    const saved = await this.workshopCloud.download(String(cloudId || ''), this.workshop);
    this.emitToRenderer('workshop:changed', { action: 'download', id: saved.id });
    return saved;
  }
  workshopCloudVote(cloudId, vote) {
    const prof = this.workshop.getAuthorProfile();
    return this.workshopCloud.vote(cloudId, vote, prof.deviceToken);
  }
  workshopCloudLike(cloudId) {
    const prof = this.workshop.getAuthorProfile();
    return this.workshopCloud.like(cloudId, prof.deviceToken);
  }
  workshopCloudReport(cloudId, reason) {
    const prof = this.workshop.getAuthorProfile();
    return this.workshopCloud.report(cloudId, reason, prof.deviceToken);
  }
  workshopCloudAdminVerify(secret) {
    return this.workshopCloud.adminVerify(secret);
  }
  workshopCloudAdminManage(cloudId, action, secret) {
    return this.workshopCloud.adminManage(cloudId, action, secret);
  }
}

module.exports = Services;
