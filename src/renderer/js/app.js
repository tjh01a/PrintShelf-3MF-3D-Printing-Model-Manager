'use strict';
import { t as tr } from './i18n.js';

/** 应用入口：bootstrap、mount 全部模块、刷新调度、快捷键、拖拽、Undo、窗口事件。 */
import { state, setState, subscribe } from './state.js';
import { api, emitRefresh, emitToast, whenBackendReady } from './api.js';
import { escapeHtml, clamp, qs, qsa, fmtBytes } from './utils.js';
import { mountGrid, renderGrid, showSkeleton, unmountGrid } from './views/grid.js';
import { mountSidebar, renderSidebar, unmountSidebar } from './views/sidebar.js';
import { applySidebar, toggleSidebar, initNarrowSidebar } from './components/sidebar-state.js';
import { applyViewClass, invalidateGridCache, isStackPopoverOpen, closeStackPopover } from './views/grid.js';
import { finishBoot, bootFailed, setStage as setBootStage } from './components/boot.js';
import { applyIconSet } from './components/icon-set.js';
import { applyMotionPrefs, watchMotionPrefs, withViewTransition, enterView, motionEnabled, startScanVortex, isScanVortexActive, cancelScanVortex, enableGlobalSmoothScroll } from './components/motion.js';
import { mountToolbar, syncToolbar, unmountToolbar } from './views/toolbar.js';
import { mountDetail, openDetail, closeDetail, refreshDetail, unmountDetail } from './views/detail.js';
import { mountSettings, openSettings, closeSettings, isSettingsOpen } from './views/settings.js';
import { mountDevices, openDevices, closeDevices, isDevicesOpen, refreshDeviceBadge, isPromptFormOpen, cancelPromptForm } from './views/devices.js';
import { mountFilaments, openFilaments, closeFilaments, isFilamentsOpen } from './views/filaments.js';
import { mountDeviceHub, closeDeviceHub, isDeviceHubOpen, deviceHubDiag, openDeviceHub } from './views/device-hub.js';
import { mountWorkshop, closeWorkshop, isWorkshopOpen, isWorkshopModalOpen, closeWorkshopModal, openWorkshop } from './views/workshop.js';
import { mountMonitorBar } from './components/monitorbar.js';
import { mountOnboarding, maybeStartOnboarding, isOnboardingOpen } from './components/onboarding.js';
import { mountLightbox, openLightbox, closeLightbox, isLightboxOpen } from './views/lightbox.js';
import { mountSpecialView, renderSpecialView, unmountSpecialView } from './views/duplicates.js';
import { mountSliced, renderSliced, unmountSliced } from './views/sliced.js';
import { mountReceipts, renderReceipts, receiptsCount, unmountReceipts } from './views/receipts.js';
import { mountToast } from './components/toast.js';
import { isModalOpen, confirmDialog, promptDialog } from './components/modal.js';
import { openClassifyPrompt } from './components/classify-prompt.js';
import { mountMenu, closeMenu, isMenuOpen } from './components/menu.js';
import { mountBulkbar, syncBulkbar } from './components/bulkbar.js';
import { mountSiteLinks, applyMakerWorldLinks } from './components/site-links.js';
import { getLanguage, setLanguage, applyStaticI18n, makerWorldRegionOf } from './i18n.js';
import { openModelsWithChoice } from './components/openwith.js';
import { pickModelsForCategory } from './components/assign.js';
import { mountEditMode, exitEditMode, isEditMode } from './components/editmode.js';
import { mountQuickOpen, close as closeQuickOpen } from './components/quickopen.js';
import { mountQuickPrint, closeQuickPrint } from './components/quickprint.js';
import { mountAnimIcons } from './components/anim-icons.js';
import { mountFarm, isFarmMode } from './views/farm.js';
import { isBambuAccountOpen, closeBambuAccount } from './components/bambuaccount.js';

let started = false;
let hasShelf = false;
let refreshQueued = false;
let refreshRunning = false;
let refreshAgain = false;
let pendingReason = 'init';
let pendingHeavy = true;
let bootDone = false;
let skeletonTimer = null;
let scanVortex = null;
let scanVortexDeferredRefresh = false;
// 只有用户主动切换导航/搜索/筛选/排序/视图模式时，才打断正在旋转的扫描漩涡；
// 扫描期 store/watcher/api 触发的任意后台刷新（如 'scan' / 'lib:changed' / 'scan:done' / 'watcher'）一律延后，绝不把漩涡提前掐断。
const VORTEX_ABORT_REASONS = new Set(['nav', 'search', 'filter', 'stat-filter', 'view', 'viewmode', 'groupmode', 'sort']);

/**
 * 纯 UI 变更（切网格/列表、按模型归组、主题、默认折叠、卡片尺寸…）不需要重新查库。
 * 以前这些操作也走完整 doRefresh：3 次 IPC + 重建几百张卡片，切个视图就卡一下。
 * 注意 'view' 是 sidebar.js「应用保存的视图」，会改 query，必须走完整刷新；
 * 设置里的网格/列表切换用 'viewmode'，工具栏按文件/按模型归组切换用 'groupmode'。
 */
const UI_ONLY_REASONS = new Set(['viewmode', 'groupmode', 'settings', 'theme', 'sidebar', 'cardSize', 'selection']);

/**
 * 只有明确的「换视图」才做转场。selection / theme / sidebar / settings 这些轻量刷新
 * 必须同步完成：startViewTransition 的回调要等快照后才执行，会把勾选、主题切换
 * 往后拖一帧，手感反而变差，也会让依赖同步 DOM 的探针读到旧状态。
 * 首屏 init 也不做动效，那时启动动画正在淡出。
 */
const VIEW_TRANSITION_REASONS = new Set(['viewmode', 'groupmode', 'view', 'smartview']);

export function init() {
  if (started) return;
  started = true;
  hasShelf = !!(typeof window !== 'undefined' && window.shelf);
  try {
    mountToast();          // 尽早注册，避免早期提示丢失
    mountGrid();
    mountSliced();
    // 与 mountGrid 对称：窗口关闭时解绑网格的委托、观察器与计时器
    window.addEventListener('pagehide', () => {
      unmountGrid();
      unmountSliced();
      unmountReceipts();
      unmountSpecialView();
      unmountDetail();
      unmountSidebar();
      unmountToolbar();
    }, { once: true });
    mountSidebar();
    mountToolbar();
    mountDetail();
    mountSettings();
    mountDevices();
    mountDeviceHub();
    mountWorkshop();
    window.addEventListener('shelf:leave-device-hub', () => { closeDeviceHub(); });
    window.addEventListener('shelf:leave-workshop', () => { closeWorkshop(); });
    window.addEventListener('shelf:leave-overlays', () => {
      closeAppMore();
      if (isMenuOpen()) closeMenu();
      if (isStackPopoverOpen()) closeStackPopover();
      if (isLightboxOpen()) closeLightbox();
      if (isBambuAccountOpen()) closeBambuAccount();
      if (isDevicesOpen()) closeDevices();
      if (isFilamentsOpen()) closeFilaments();
      if (isSettingsOpen()) closeSettings();
      if (isDeviceHubOpen()) closeDeviceHub();
      if (isFarmMode()) {
        const brand = document.getElementById('brand-home');
        if (brand) brand.click();
      }
    });
    window.__printshelfDeviceHub = () => deviceHubDiag();
    window.__printshelfOpenDevices = () => openDeviceHub();
    window.__printshelfOpenWorkshop = () => openWorkshop();
    mountFilaments();
    mountMonitorBar();     // 主界面常驻打印监控条（设置里可关）
    mountLightbox();
    mountSpecialView();
    mountReceipts();
    mountMenu();
    mountBulkbar();
    mountEditMode();       // 长按进入的编辑模式（操作条由它懒创建）
    mountQuickOpen();      // 「用切片软件打开」的悬停二层菜单
    mountQuickPrint();     // 切片卡片「发送到打印机」的悬停二层菜单
    mountAnimIcons();      // 控件图标本体 Q 弹微动效（全局委托 + 顶栏静态图标升级）
    enableGlobalSmoothScroll(); // 全局阻尼惯性滚轮（设备中心 / 农场 / 设置 / 耗材 / 弹窗 / 侧栏全覆盖）
    mountFarm();           // 3D 打印农场工作台（左上角点击切换）
    mountOnboarding();     // 首次启动向导（空库 + 未完成时才弹，见 maybeStartOnboarding）

    bindRefresh();
    bindWebLinks();
    mountSiteLinks().catch(() => {});
    bindGlobalKeys();
    bindDragDrop();
    bindTitlebar();
    bindStatsFilters();
    bindContentError();
    bindScanProgress();
    bindWindowClicks();
    subscribe(onState);
  } catch (err) {
    emitToast('error', (err && err.message) || tr('初始化失败'));
    bootFailed('mount');
    return;
  }
  bootstrap()
    .then(() => {
      emitRefresh('init');
      // 设置已经读进来了，这里再判断「是否要提示未匹配」，不会误判默认值
      bindClassifyPrompt();
      // 首次启动：空库且没走完向导才拦；老用户库里有数据会被静默标记，不打扰
      maybeStartOnboarding().catch(() => {});
    })
    .catch((err) => {
      emitToast('error', (err && err.message) || tr('初始化失败'));
      bootFailed('bootstrap');
    });
}

if (typeof document !== 'undefined') {
  // 窗口先于主进程服务出现：等后端就绪再挂载各模块，避免 mountDevices 等
  // 在 IPC handler 注册前发请求、弹一串「操作失败」。等待期间由启动动画接管画面。
  const start = () => {
    Promise.resolve(whenBackendReady()).then((r) => {
      // 后端明确失败 / 超时：不要再走 bootstrap（否则会拿不到数据还弹一串错误），
      // 直接用中文错误收掉启动动画。
      if (r && r.ok === false) {
        const msg = r.message || (r.reason === 'timeout'
          ? tr('连接本地服务超时，请确认 PrintShelf 桌面应用已正常启动')
          : tr('后端启动失败，请重启 PrintShelf'));
        emitToast('error', msg);
        bootFailed(r.reason || 'backend', msg);
        return;
      }
      init();
    }, (err) => {
      emitToast('error', tr('后端启动失败：') + ((err && err.message) || tr('未知原因')));
      bootFailed('backend');
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
}

// ---------- bootstrap ----------
async function bootstrap() {
  // 窗口现在先于主进程服务创建，这样启动动画从「双击图标」那一刻就在。
  // 后端就绪前不发 IPC，避免 bootstrap 撞上「还没注册 handler」而误报错误。
  const ready = await whenBackendReady();
  if (ready && ready.ok === false) {
    // 兜底：若 init 被其它入口直接调用，也不要在后端失败时继续 bootstrap
    const err = new Error(ready.message || tr('后端未就绪'));
    err.ready = ready;
    throw err;
  }
  let data = {};
  try {
    data = await api.bootstrap();
  } catch (_) {
    data = {};
    emitToast('warn', hasShelf
      ? tr('读取本地数据失败，请稍后重试')
      : tr('请在 PrintShelf 桌面应用中打开以加载数据'));
  }
  const s = data || {};
  const ui = (s.settings && s.settings.ui) || {};
  const info = s.info || {};
  // settings.json 是语言的权威来源；localStorage 只保证模块顶层文案首帧不闪中文。
  const wanted = ui.language === 'en-US' ? 'en-US' : 'zh-CN';
  const languageChanged = getLanguage() !== wanted;
  if (languageChanged) {
    setLanguage(wanted);
    // 模块顶层有预设文案（菜单、设置 tab、引导步骤等）。首帧若语言与磁盘设置不一致，
    // 先写 localStorage 再重载一次，让这些常量在 import 阶段就用正确语言求值。
    let retried = false;
    try { retried = sessionStorage.getItem('printshelf-language-retried') === wanted; } catch (_) {}
    if (!retried) {
      try { sessionStorage.setItem('printshelf-language-retried', wanted); } catch (_) {}
      setTimeout(() => { api.win('reload').catch(() => {}); }, 30);
      return;
    }
  }
  applyStaticI18n();
  applyMakerWorldLinks(makerWorldRegionOf(s.settings));
  updateLanguageButton();
  if (languageChanged) emitRefresh('language');
  const cardSize = clamp(ui.cardSize || 220, 140, 340);
  setState({
    ready: true,
    info: s.info || {},
    settings: s.settings || {},
    categories: s.categories || [],
    tags: s.tags || [],
    views: s.views || [],
    libraryVersion: Number(s.libraryVersion) || 0,
    stats: s.stats || {},
    smartCounts: s.smartCounts || {},
    receiptsCount: s.receiptsCount != null ? Number(s.receiptsCount) || 0 : null,
    slicedStats: (s.sliced && s.sliced.stats) || {},
    slicedFolders: (s.sliced && s.sliced.folders) || [],
    folders: s.folders || (s.settings && s.settings.folders) || [],
    slicers: s.slicers || [],
    backups: s.backups || [],
    view: ui.view === 'list' ? 'list' : 'grid',
    groupByModel: ui.groupByModel === true,
    cardSize,
    theme: ui.theme || 'light',
    sidebarCollapsed: !!ui.sidebarCollapsed,
    query: {
      ...state.query,
      sortBy: ui.sortBy || state.query.sortBy,
      sortDir: ui.sortDir || state.query.sortDir,
    },
  }, 'bootstrap');
  // 两个总回退开关：lucide/full 是默认，legacy/off 等价于改造前界面。
  // applyIconSet('lucide') 是零 DOM 操作（index.html 内联的就是 Lucide 路径）。
  applyIconSet(ui.iconSet === 'legacy' ? 'legacy' : 'lucide');
  applyMotionPrefs();
  watchMotionPrefs();
  applyTheme(ui.theme || 'light');
  applyCardSize(cardSize);
  applyCardDepth(ui.cardDepth != null ? ui.cardDepth : 60);
  applyCardMeta(ui.showCardMeta === true);
  applyCardCatStyle(ui.cardCatStyle);
  applyMosaic(ui.sizeMosaic === true);
  applySidebar(!!ui.sidebarCollapsed);
  // 窄屏下侧栏是盖在主区上的抽屉：进入窄屏自动收起、回到宽屏恢复原状
  initNarrowSidebar();
  updateDataDir(s.dataDir || info.dataDir || '');

  // 启动时设置/库/库存流水损坏并已恢复：给可读提示 + 打开数据目录，别让用户以为配置自己没了
  const recs = Array.isArray(s.recoveries) ? s.recoveries : (s.recovery ? [s.recovery] : []);
  const alerts = recs.filter((r) => r && (r.kind === 'settings-corrupt' || r.kind === 'corrupt' || r.kind === 'invalid-structure'));
  for (const rec of alerts.slice(0, 2)) {
    emitToast('warn', rec.message || tr('数据文件已损坏，已自动恢复'), {
      actionLabel: tr('打开数据目录'),
      action: () => { api.openDataDir().catch(() => {}); },
      duration: 15000,
    });
  }
}
function applyTheme(theme) {
  let t = theme || 'light';
  if (t === 'system') {
    t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  }
  document.documentElement.setAttribute('data-theme', t);
  state.theme = t;
  // 设置页读的是 state.settings.ui.theme，工具栏切换时也要同步，
  // 否则「刚切成深色，打开设置还是显示浅色」
  const settings = state.settings || {};
  state.settings = { ...settings, ui: { ...(settings.ui || {}), theme: theme || 'light' } };
  const btn = qs('#btn-theme');
  if (btn) {
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', t === 'dark' ? '#i-sun' : '#i-moon');
  }
}
function applyCardSize(size) {
  document.documentElement.style.setProperty('--card-w', size + 'px');
}
/** 卡片底色深浅（0–100）：写一个百分比，浅/深主题各自的 color-mix 自动换算。 */
function applyCardDepth(v) {
  const d = Number(v);
  const pct = Number.isFinite(d) ? Math.max(0, Math.min(100, Math.round(d))) : 60;
  document.documentElement.style.setProperty('--card-depth', pct + '%');
}
function applyCardMeta(on) {
  document.documentElement.dataset.cardMeta = on ? 'on' : 'off';
}
function applyCardCatStyle(style) {
  document.documentElement.dataset.cardCatStyle = (style === 'stripe' || style === 'none') ? style : 'glow';
}
/**
 * 42 · 卡片大小拼贴（Beta）：与 settings.js 的 applyMosaic 写同一个 dataset。
 * 所有新 CSS 都以 html[data-mosaic="on"] 为前缀，关掉时一条都不命中。
 */
function applyMosaic(on) {
  document.documentElement.dataset.mosaic = on ? 'on' : 'off';
}
function updateDataDir(dir) {
  const el = qs('#status-datadir');
  if (!el) return;
  el.textContent = dir ? tr('数据目录：') + dir : tr('数据目录');
  el.title = dir || tr('点击打开数据目录');
}

// ---------- 刷新调度（连续事件合并到一帧 + 单飞） ----------
/** 查询条件指纹：键排序后序列化，用来判断一次异步查询返回时条件是否已经变了。 */
function querySignature(q) {
  const o = q || {};
  return JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
}

function scheduleRefresh(reason) {
  const r = reason || 'refresh';
  // 扫描卡片漩涡全生命周期（聚拢 → 旋转 → 甩飞 → 名字淡显归位）内：
  // 只放行用户主动导航类操作（打断漩涡）；其余后台刷新一律延后到动效彻底结束，杜绝收尾 1 秒被后台重绘卡一下。
  if (scanVortex && !scanVortex.cancelled) {
    if (VORTEX_ABORT_REASONS.has(r)) {
      abortScanVortex();
    } else if (!UI_ONLY_REASONS.has(r)) {
      if (r !== 'scan:done') scanVortexDeferredRefresh = true;
      return;
    }
  }
  pendingReason = r;
  // 合并窗口里只要有一个「需要查库」的原因，这一轮就按完整刷新跑，别把数据刷新丢了
  if (!UI_ONLY_REASONS.has(r)) pendingHeavy = true;
  if (refreshRunning) { refreshAgain = true; return; }
  if (refreshQueued) return;
  refreshQueued = true;
  // 用定时器而非 requestAnimationFrame：窗口在后台或被遮挡时 Chromium 会暂停 rAF，
  // 那样首屏刷新与后续 lib:changed 刷新都不会执行，界面会一直是空的。
  setTimeout(() => {
    refreshQueued = false;
    runRefresh();
  }, 16);
}

async function runRefresh() {
  const heavy = pendingHeavy;
  const reason = pendingReason;
  pendingHeavy = false;
  refreshRunning = true;
  try {
    if (heavy) await doRefresh(reason);
    else if (VIEW_TRANSITION_REASONS.has(reason)) {
      withViewTransition(() => doLightRefresh(reason), { reason, maxCards: 150 });
    } else doLightRefresh(reason);
  } finally {
    refreshRunning = false;
    // 启动动画在第一轮界面真正画完后收掉；异常路径由 bootFailed / 超时兜底。
    // 只有「首屏真的有卡片」或「库确实是空的」才收：早期空刷新（挂载阶段的
    // 瞬时事件）不能把动画提前关掉，否则用户会看到先白屏、后慢慢长卡片。
    const content = qs('#content');
    const hasCards = !!(content && qsa('.card', content).length > 0);
    const hasError = !!(content && content.classList && content.classList.contains('content-error'));
    // state.total 是「本轮查询结果」，初始化时默认 0，不能拿它判断空库；
    // 用 bootstrap 带回的 stats.total，避免第一轮还没查库就把动画关掉。
    const libraryTotal = Number(state.stats && state.stats.total);
    const emptyLibrary = !!(state.ready && Number.isFinite(libraryTotal) && libraryTotal === 0);
    if (!bootDone && (hasCards || emptyLibrary || hasError)) {
      bootDone = true;
      try {
        await preloadFirstScreenThumbs();
      } catch (_) { /* 图片失败也让启动收尾 */ }
      finishBoot('ready');
    }
    if (refreshAgain) {
      refreshAgain = false;
      scheduleRefresh(pendingReason);
    }
  }
}

/** 启动动画期间真正预热首屏缩略图（不是假装转圈）。 */
const BOOT_THUMB_LIMIT = 30;
const BOOT_THUMB_WAIT_MS = 5000;
function imageReady(img) {
  if (!img) return Promise.resolve();
  if (img.complete) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      img.removeEventListener('load', finish);
      img.removeEventListener('error', finish);
      resolve();
    };
    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', finish, { once: true });
    // decode() 把「文件读到 + 解码完成」都等掉；不支持 decode 的内核靠 load 兜底。
    if (typeof img.decode === 'function') {
      Promise.resolve(img.decode()).then(finish, finish);
    }
  });
}

async function preloadFirstScreenThumbs() {
  const content = qs('#content');
  if (!content) return { requested: 0, ms: 0 };
  const imgs = qsa('.card .card-img', content).slice(0, BOOT_THUMB_LIMIT);
  if (!imgs.length) return { requested: 0, ms: 0 };
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  setBootStage('thumbs', 96);
  const waits = [];
  for (const img of imgs) {
    // 首屏卡片不等 IntersectionObserver：直接把前 30 张的 src 点上，
    // 让磁盘读取和图片解码在启动动画还盖着的时候完成。
    const dataSrc = img.getAttribute('data-src');
    if (dataSrc) {
      img.removeAttribute('data-src');
      // 首屏预热改成 eager：启动遮罩还在，应该现在就把图读进来，而不是等滚动。
      img.loading = 'eager';
      img.src = dataSrc;
    }
    if (img.currentSrc || img.getAttribute('src')) waits.push(imageReady(img));
  }
  if (waits.length) {
    await Promise.race([
      Promise.all(waits),
      new Promise((resolve) => setTimeout(resolve, BOOT_THUMB_WAIT_MS)),
    ]);
  }
  const ms = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10;
  const out = { requested: imgs.length, loaded: waits.length, ms };
  if (typeof window !== 'undefined') window.__printshelfBootThumbs = out;
  return out;
}

/** 纯 UI 刷新：不查库、按需同步 DOM（groupmode 重算叠放分组但不查库） */
function doLightRefresh(reason) {
  applyViewClass();          // 网格 / 列表切换只改 className
  if (reason === 'groupmode' && state.contentMode === 'normal') {
    renderGrid();
    if (state.activeId) Promise.resolve(refreshDetail()).catch(() => {});
  }
  renderSidebar();
  syncToolbar();
  syncBulkbar();
  renderStats();
  updateEmptyState();
  updateStatusBar();
}

function bindRefresh() {
  window.addEventListener('shelf:refresh', (e) => {
    scheduleRefresh((e && e.detail && e.detail.reason) || 'refresh');
  });
  // 库内容变了：版本号推进 + 所有视图快照作废。下一轮刷新会重新取数并写入新快照。
  window.addEventListener('shelf:libchanged', (e) => {
    const v = Number(e && e.detail && e.detail.version);
    if (v > 0) state.libraryVersion = v;
    dropViewSnapshots();
  });
  // 回执是异步拉的：渲染完成后补刷底栏「共 N 条回执」与侧栏角标，避免停在模型数或已打印模型数
  window.addEventListener('shelf:receipts-rendered', (e) => {
    if (e && e.detail && e.detail.fresh) {
      const nextRc = receiptsCount();
      if (state.receiptsCount !== nextRc) {
        state.receiptsCount = nextRc;
        renderSidebar();
      }
    }
    if (state.contentMode === 'receipts') updateStatusBar();
  });
  // docs/14：耗材改价 / 增删会推 filaments:changed，卡片价格来自派生成本缓存，
  // 必须跟着重算。filaments.js 自己的保存流程也会 emitRefresh，这里覆盖外部调用路径。
  window.addEventListener('filaments:changed', () => emitRefresh('costs'));
  // 42 · 拼贴开关变了：「settings」是轻量刷新（只改 className，不重画卡片），
  // 这里显式重排一次；只有模型库网格会真的变样，其它视图照旧。
  window.addEventListener('shelf:mosaic-changed', () => {
    if (state.contentMode === 'normal') renderGrid();
    else if (state.contentMode === 'sliced') renderSliced();
  });
  // 首次向导完成后，可选配置入口直接打开对应面板（onboarding 不反向 import 设置页）。
  window.addEventListener('shelf:open-setup', (e) => {
    const tab = e && e.detail && e.detail.tab;
    if (tab === 'slicers') openSettings('slicers');
    else if (tab === 'filaments') openFilaments();
  });
}

/**
 * 统计条右侧的「模型网站」导航。
 * URL 是 index.html 里写死的 data-url 常量，这里不拼接字符串；点击只走
 * api.openExternal → 主进程 shell.openExternal（那里还会再校验 ^https?://），
 * 用系统浏览器打开，绝不在 app:// 页面内导航（CSP 不允许，也会把窗口变空白）。
 */
function bindWebLinks() {
  const root = qs('#stats-links');
  if (!root) return;
  root.addEventListener('click', async (e) => {
    const btn = (e.target instanceof Element) ? e.target.closest('button[data-url]') : null;
    if (!btn || !root.contains(btn)) return;
    try {
      await api.openExternal(btn.getAttribute('data-url') || '');
    } catch (err) {
      emitToast('error', tr('打开网页失败：') + ((err && err.message) || tr('未知错误')));
    }
  });
}
/**
 * 首屏后由渲染层主动查一次「一次都没匹配上」的模型，弹表单式弹窗：
 * 缩略图 + 分类下拉 + 跳过；词库去「设置 → 自动分类」里改。本次运行只弹一次。
 */
let classifyPrompted = false;
function bindClassifyPrompt() {
  // 诊断字段：探针据此确认「是否查过、查到了什么、有没有弹」
  window.__printshelfClassify = { checked: 0, unmatched: 0, shown: 0, error: null };
  // 走查要截这个弹窗时手动调它，参数同主进程给的 unmatched 数组
  window.__printshelfPromptUnmatched = (items) => showClassifyPrompt(Array.isArray(items) ? items : []);
  scheduleUnmatchedCheck();
}

/**
 * 首屏画完后主动查一次「还有哪些没匹配上」，由渲染层直接弹窗。
 * 不走主进程推送：推送要赌渲染层 EventBus 的注册时序，这一版实测会丢事件；
 * classifyRun 只读 + 干跑，没有可分类项时连库都不写，成本可以忽略。
 */
function scheduleUnmatchedCheck() {
  // capture / 走查模式不自动弹：弹窗会挡住其它探针要点的按钮。
  // 需要截这个弹窗的探针调 window.__printshelfPromptUnmatched([...]) 手动触发。
  try {
    if (String(window.location.search || '').indexOf('capture=1') >= 0) return;
  } catch (_) { /* 非标准 location，照常检查 */ }
  setTimeout(() => {
    const diag = window.__printshelfClassify;
    const cfg = (state.settings && state.settings.classify) || {};
    if (cfg.enabled === false || cfg.onStartup === false || cfg.promptUnmatched === false) return;
    diag.checked++;
    api.classifyRun({ startup: true })
      .then((r) => {
        if (!r || !Array.isArray(r.unmatched) || !r.unmatched.length) return;
        if (classifyPrompted) return;
        diag.unmatched = r.unmatched.length;
        classifyPrompted = true;
        diag.shown++;
        return showClassifyPrompt(r.unmatched);
      })
      .catch((e) => { diag.error = (e && e.message) || String(e); });
  }, 1400);
}

async function showClassifyPrompt(items) {
  const res = await openClassifyPrompt({
    items,
    categories: state.categories || [],
  });
  // res=null 是 Esc / 点 X / 点遮罩，随手关掉不算跳过，下次仍提醒。
  if (!res || typeof res !== 'object') return;
  // 记录跳过：点「全部跳过」记全部未匹配；点「应用」仅记本次保持「跳过（保持未分类）」的行。
  // 先记再提示，写失败也不影响本次关闭。
  if (Array.isArray(res.skipped) && res.skipped.length) {
    try {
      const s = await api.classifySkipUnmatched(res.skipped, { onlyGiven: res.skipAll === false });
      if (s && Array.isArray(s.skippedIds)) {
        // 同步本地 settings，避免本次运行内再次读取到旧跳过名单
        state.settings = {
          ...state.settings,
          classify: {
            ...(state.settings.classify || {}),
            skippedIds: s.skippedIds,
            ...(Array.isArray(s.skippedKeys) ? { skippedKeys: s.skippedKeys } : {}),
          },
        };
      }
      if (window.__printshelfClassify) window.__printshelfClassify.skipped = res.skipped.length;
      if (!Array.isArray(res.picked) || !res.picked.length) {
        emitToast('info', tr('已跳过 ') + res.skipped.length + tr(' 个模型的分类提醒'));
      }
    } catch (_) { /* api 层已 toast；跳过记录失败不该阻塞归类流程 */ }
  }
  const picks = Array.isArray(res.picked) ? res.picked : [];
  if (!picks.length) return;
  // 同一个分类的模型合成一次 bulk 写库，最多 5 组
  const byCat = new Map();
  for (const p of picks) {
    if (!p || !p.categoryId) continue;
    if (!byCat.has(p.categoryId)) byCat.set(p.categoryId, []);
    byCat.get(p.categoryId).push(p.id);
  }
  let done = 0;
  for (const [catId, ids] of byCat) {
    try {
      await api.bulk(ids, { categoryId: catId });
      done += ids.length;
    } catch (_) { /* 某一组失败不影响其它组 */ }
  }
  if (done) emitToast('success', tr('已归类 ') + done + tr(' 个模型'));
  emitRefresh('classify');
}

/** 把选择集裁剪到当前结果集内（不可见的条目自动取消勾选） */
function pruneSelection(items) {
  // 回执视图的选择集存的是回执 id（rcp-…），不能拿模型列表去裁剪
  if (state.contentMode === 'receipts') return;
  const sel = state.selection;
  if (!sel || typeof sel.forEach !== 'function' || !sel.size) return;
  const visible = new Set((items || []).map((m) => m.id));
  for (const id of Array.from(sel)) {
    if (!visible.has(id)) sel.delete(id);
  }
}

/**
 * 视图数据内存快照：同一个查询条件（筛选/排序）再次进入时，只要库版本没变，
 * 就直接复用上次的 items / stats / smartCounts / costs，不再发 4 次 IPC。
 * 版本变化（收藏、改名、扫描、导入…）由 lib:changed 统一失效，不靠时间戳猜。
 */
const viewSnapshots = new Map();
const VIEW_SNAPSHOT_MAX = 8;
// 成本/耗材变化不改 library.json，版本号不会动，必须绕过快照重算
const COST_DRIVEN_REASONS = new Set(['costs', 'stock:changed', 'filaments:changed']);

function rememberViewSnapshot(key, mode, data) {
  if (!key || !data || !(Number(data.version) > 0)) return;
  // 刷新已有键时先删再插，Map 的插入顺序就是 LRU 顺序
  viewSnapshots.delete(key);
  viewSnapshots.set(key, {
    version: Number(data.version),
    mode,
    items: data.items || [],
    total: data.total || 0,
    facets: data.facets || {},
    stats: data.stats || {},
    smartCounts: data.smartCounts || {},
    costs: data.costs || {},
  });
  while (viewSnapshots.size > VIEW_SNAPSHOT_MAX) {
    viewSnapshots.delete(viewSnapshots.keys().next().value);
  }
}

function dropViewSnapshots() { viewSnapshots.clear(); }

/**
 * 42 · 上一次真正画完的视图（模式 + smart）。用来判断「这次是不是从别的界面切回模型库」。
 * 必须自己记：侧栏点下去时 state.query.smart 已经换成新值了，doRefresh 里读不到旧值。
 */
let lastRenderedMode = null;
let lastRenderedSmart = null;
let lastRenderedCategoryId = null;

/**
 * 44 · 侧栏「模型库」组的四个入口（全部模型 / 收藏 / 最近打开 / 切片模型）。
 * 切到这四个入口里的任意一个，并且和上一次渲染的不是同一个视图时，播飞入动画。
 * 其它入口（成本 / 质量组）不播，避免特殊视图里出现和内容无关的动效。
 */
const LIBRARY_SMART_VIEWS = new Set(['all', 'favorites', 'recentOpened', 'sliced']);
function isLibraryView(mode, smart) {
  return mode === 'sliced' || (mode === 'normal' && LIBRARY_SMART_VIEWS.has(smart));
}

async function doRefresh(reason) {
  const smart = state.query.smart;
  // 「已完成打印」走打印回执视图（docs/13）；重复 / 同款变体 / 损坏 / 失效走各自特殊视图
  const SPECIAL_MODES = { duplicates: true, missing: true, variants: true, broken: true };
  const mode = smart === 'sliced' ? 'sliced'
    : (smart === 'printed' ? 'receipts'
      : (SPECIAL_MODES[smart] ? smart : 'normal'));
  const prevMode = state.contentMode;
  // 42/44 · 飞入动画的触发条件：切到「模型库」组的四个入口之一，且和上一次渲染的不是同一个视图。
  // 首屏（lastRenderedMode 还是 null）不播 —— 那时启动动画正在淡出。
  const catId = state.query && state.query.categoryId ? String(state.query.categoryId) : null;
  const enterFromOtherView = isLibraryView(mode, smart) && lastRenderedMode !== null &&
    (lastRenderedMode !== mode || lastRenderedSmart !== smart || lastRenderedCategoryId !== catId);
  lastRenderedMode = mode;
  lastRenderedSmart = smart;
  lastRenderedCategoryId = catId;
  state.contentMode = mode;
  if (prevMode !== mode) {
    // 统计条在模型/切片之间切换时必须强制重画，否则同签名会跳过、留下上一模块的数字。
    lastStatsSig = '';
    lastSlicedStatsSig = '';
  }
  // 视图切换时退出长按编辑模式：回执 id 与模型 id 不能共用同一批勾选
  if (prevMode && prevMode !== mode && state.editMode) exitEditMode();
  if (mode === 'sliced' && state.selection.size) state.selection.clear();
  // 进入切片前把模型卡片摘下来，回到“全部模型”时可直接复用已解码的 DOM。
  if (mode === 'sliced' && prevMode !== 'sliced') invalidateGridCache();

  if (!hasShelf) {
    // 浏览器直接打开调试：不反复发请求，仅用空数据渲染，不白屏
    setState({ items: [], total: 0, facets: {} }, 'refresh');
    if (mode === 'receipts') renderReceipts();
    else if (mode === 'sliced') renderSliced({ enterFromOtherView });
    else if (mode !== 'normal') renderSpecialView(mode);
    else renderGrid({ enterFromOtherView });
    renderSidebar();
    syncToolbar();
    syncBulkbar();
    updateEmptyState();
    updateStatusBar();
    return;
  }

  let ok = false;
  // 27 · 切片模型：走独立 IPC，绝不调用 query/stats/smartCounts/modelsCosts，
  // 否则模型库的 175 个计数会被切片文件污染。
  if (mode === 'sliced') {
    const allowedSorts = new Set(['createdAt', 'name', 'size', 'mtime', 'plates', 'weightG']);
    if (!allowedSorts.has(state.query.sortBy)) {
      state.query.sortBy = 'createdAt';
    }
    let res = null;
    try {
      res = await api.slicedList({
        keyword: state.query.keyword || '',
        sortBy: state.query.sortBy,
        sortDir: state.query.sortDir,
      });
    } catch (_) { /* api 层已统一提示 */ }
    const data = res || { items: [], total: 0, stats: state.slicedStats, folders: state.slicedFolders };
    const shouldAutoScan = !!(data.folders && data.folders.length) && !state.slicedAutoScanDone;
    setState({
      slicedItems: data.items || [],
      slicedTotal: Number(data.total) || 0,
      slicedStats: data.stats || state.slicedStats || {},
      slicedFolders: data.folders || state.slicedFolders || [],
      slicedLoaded: true,
      slicedAutoScanDone: state.slicedAutoScanDone || shouldAutoScan,
    }, 'refresh');
    if (shouldAutoScan) {
      // 首次进入切片模块时延后 750ms 后台扫一次，避免 sliced:changed 立刻打断首屏卡片飞入动效
      setTimeout(() => { Promise.resolve(api.slicedScan({})).catch(() => {}); }, 750);
    }
    clearTimeout(skeletonTimer);
    skeletonTimer = null;
    renderSliced({ enterFromOtherView });
    renderSidebar();
    syncToolbar();
    syncBulkbar();
    renderStats();
    updateEmptyState();
    updateStatusBar();
    return;
  }

  // 空库首屏/慢查询：250ms 后还没有卡片才显示骨架，正常快路径不闪一下。
  // 已有内容的筛选刷新不替换卡片，避免打断滚动和缩略图缓存。
  if (!(state.items && state.items.length)) {
    clearTimeout(skeletonTimer);
    skeletonTimer = setTimeout(() => showSkeleton(6), 250);
  }
  const cacheKey = mode + '|' + JSON.stringify(state.query);
  const querySig = querySignature(state.query);
  const cached = (!COST_DRIVEN_REASONS.has(reason) && state.libraryVersion > 0)
    ? viewSnapshots.get(cacheKey) : null;
  const hit = !!(cached && cached.version === state.libraryVersion && cached.mode === mode);
  try {
    if (hit) {
      // 同一查询条件 + 库版本未变：直接挂内存快照，0 次 IPC
      const items = cached.items || [];
      pruneSelection(items);
      setState({
        items,
        total: cached.total || 0,
        facets: cached.facets || {},
        stats: cached.stats || state.stats,
        smartCounts: cached.smartCounts || state.smartCounts,
        costs: cached.costs || state.costs,
      }, 'refresh');
    } else {
      // 首屏 bootstrap 刚取过 stats / smartCounts，直接用，省掉两次全库遍历。
      // 之后的操作照常走 IPC，保证数据新鲜。
      const firstPaint = reason === 'init';
      const [res, stats, counts, costs] = await Promise.all([
        // 普通视图只要卡片字段；重复/变体/失效视图需要路径、备注与变体角色
        api.query({ ...state.query, project: mode === 'normal' ? 'card' : 'special' }),
        firstPaint ? state.stats : api.stats().catch(() => state.stats),
        firstPaint ? state.smartCounts : api.smartCounts().catch(() => state.smartCounts),
        api.modelsCosts().catch(() => state.costs),
      ]);
      // 慢查询期间用户又切了视图/筛选：旧条件的结果不许盖新界面。
      // 丢掉这一次，refreshAgain 已经排好下一轮，最终以最后一次选择为准。
      if (querySignature(state.query) !== querySig) {
        clearTimeout(skeletonTimer);
        skeletonTimer = null;
        refreshAgain = true; // 兜底：即使没人触发过 scheduleRefresh，也要按新条件重跑一轮
        return;
      }
      const items = (res && res.items) || [];
      // 关键：筛选/搜索后，选择集里可能残留已经不可见的 id。
      // 不裁剪的话，用户点「删除勾选」会连看不见的模型一起删掉。
      pruneSelection(items);
      const version = Number(res && res.version) || state.libraryVersion;
      setState({
        items,
        total: (res && res.total) || 0,
        facets: (res && res.facets) || {},
        stats: stats || state.stats,
        smartCounts: counts || state.smartCounts,
        costs: costs || state.costs,
        libraryVersion: version,
      }, 'refresh');
      // 只缓存「带版本」的结果；老主进程没给版本时宁可每次重取，也不拿旧数据赌
      if (Number(res && res.version) > 0) {
        rememberViewSnapshot(cacheKey, mode, {
          version: Number(res.version),
          items,
          total: (res && res.total) || 0,
          facets: (res && res.facets) || {},
          stats: stats || state.stats,
          smartCounts: counts || state.smartCounts,
          costs: costs || state.costs,
        });
      }
    }
    ok = true;
  } catch (_) { /* api 层已统一 toast，这里再把主区切到可重试的错误态 */ }

  clearTimeout(skeletonTimer);
  skeletonTimer = null;
  if (ok) {
    if (mode === 'normal') renderGrid({ enterFromOtherView });
    else if (mode === 'receipts') { invalidateGridCache(); renderReceipts(); }
    else { invalidateGridCache(); renderSpecialView(mode); }
    if (state.activeId) Promise.resolve(refreshDetail()).catch(() => {});
  } else {
    renderContentError();
  }
  renderSidebar();
  syncToolbar();
  syncBulkbar();
  renderStats();
  updateEmptyState();
  updateStatusBar();
  // 完整刷新（换分类 / 应用保存视图）不做整页快照，只给内容区一次 180ms 淡入。
  // DOM 已经在上面同步更新完毕，所以不会拖慢任何依赖同步状态的探针。
  if (VIEW_TRANSITION_REASONS.has(reason) && motionEnabled('fade')) {
    enterView(qs('#content'), { distance: 6 });
  }
}

// ---------- 顶部统计条 ----------
let lastStatsSig = '';
let lastSlicedStatsSig = '';
let lastStatValues = null;   // 上一轮各项数值，用于「变化才弹一下」

const DEFAULT_STATS_HIDDEN = {
  queued: true,
  printed: true,
  favorites: true,
  duplicates: true,
};

function isStatItemVisible(ui, key) {
  const hidden = (ui && ui.statsHidden && typeof ui.statsHidden === 'object') ? ui.statsHidden : null;
  if (hidden && Object.prototype.hasOwnProperty.call(hidden, key)) return !hidden[key];
  return !DEFAULT_STATS_HIDDEN[key];
}

/** 统计项是否正好对应当前筛选，用来给按钮一个轻量选中态。 */
function statFilterActive(key) {
  const q = state.query || {};
  // 统计按钮的选中态只看「非打印状态」的干扰条件；否则点「未打印」时，
  // printStatuses 自身会让 noFacet 永远为 false，按钮永远不亮。
  const noFacet = !q.keyword && !q.categoryId && !(q.tagIds && q.tagIds.length)
    && !q.folderId && !q.drive && !q.favoritesOnly && !q.ratingMin && !(q.statuses && q.statuses.length)
    && !q.format;
  const noPrint = noFacet && !(q.printStatuses && q.printStatuses.length);
  if (key === 'stl') return q.smart === 'all' && q.format === 'stl' && !q.keyword && !q.categoryId && !(q.tagIds && q.tagIds.length) && !q.folderId && !q.drive;
  if (key === 'glb') return q.smart === 'all' && q.format === 'glb' && !q.keyword && !q.categoryId && !(q.tagIds && q.tagIds.length) && !q.folderId && !q.drive;
  if (key === 'step') return q.smart === 'all' && q.format === 'step' && !q.keyword && !q.categoryId && !(q.tagIds && q.tagIds.length) && !q.folderId && !q.drive;
  if (key === 'total') return q.smart === 'all' && noPrint;
  if (key === 'duplicates') return q.smart === 'duplicates' && !q.format;
  if (key === 'favorites') return !q.format && !(q.printStatuses && q.printStatuses.length) && !!q.favoritesOnly
    && !q.keyword && !q.categoryId && !(q.tagIds && q.tagIds.length) && !q.folderId && !q.drive && !q.ratingMin && !(q.statuses && q.statuses.length);
  return noFacet && q.smart === 'all' && (q.printStatuses || []).length === 1
    && q.printStatuses[0] === key;
}

/** 点统计 = 切换一个全库筛选；清掉分类/标签/目录/盘符/关键词，避免「显示 189，列表 0」。 */
function applyStatFilter(key) {
  if (!key || key === 'size') return;
  const isStlToggleOff = key === 'stl' && state.query && state.query.smart === 'all' && state.query.format === 'stl';
  const isGlbToggleOff = key === 'glb' && state.query && state.query.smart === 'all' && state.query.format === 'glb';
  const isStepToggleOff = key === 'step' && state.query && state.query.smart === 'all' && state.query.format === 'step';
  const next = {
    ...state.query,
    keyword: '',
    categoryId: null,
    tagIds: [],
    folderId: null,
    drive: null,
    ratingMin: 0,
    printStatuses: [],
    statuses: [],
    favoritesOnly: false,
    format: undefined,
    smart: 'all',
  };
  if (key === 'stl') {
    if (!isStlToggleOff) next.format = 'stl';
  } else if (key === 'glb') {
    if (!isGlbToggleOff) next.format = 'glb';
  } else if (key === 'step') {
    if (!isStepToggleOff) next.format = 'step';
  } else if (key === 'duplicates') {
    next.smart = 'duplicates';
  } else if (key === 'favorites') {
    next.favoritesOnly = true;
  } else if (key !== 'total') {
    next.printStatuses = [key];
  }
  setState({ query: next }, 'query');
  renderStats();
  renderSidebar();
  emitRefresh('stat-filter');
}

function bindStatsFilters() {
  const cells = qs('#stats-cells');
  if (!cells) return;
  cells.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-stat-filter]') : null;
    if (!btn || !cells.contains(btn)) return;
    e.preventDefault();
    applyStatFilter(btn.dataset.statFilter);
  });
  // 统计条不画滚动条了，改成滚轮横向滚动（竖向滚轮直接当横向用），
  // 并在真的溢出时才加边缘渐隐，否则右侧会一直糊一块。
  cells.addEventListener('wheel', (e) => {
    if (cells.scrollWidth <= cells.clientWidth + 1) return;
    const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!dx) return;
    cells.scrollLeft += dx;
    e.preventDefault();
  }, { passive: false });
  cells.addEventListener('scroll', syncStatsOverflow, { passive: true });
  window.addEventListener('resize', syncStatsOverflow);
  // 详情抽屉开合会改变主区宽度（不触发 window resize），这里补一个尺寸观察
  if (typeof ResizeObserver === 'function') {
    try { new ResizeObserver(syncStatsOverflow).observe(cells); } catch (_) { /* 老环境忽略 */ }
  }
  syncStatsOverflow();
}
/** 统计格子真的溢出时才加右侧渐隐；内容重画后都要重新量一次 */
function syncStatsOverflow() {
  const cells = qs('#stats-cells');
  if (!cells) return;
  cells.classList.toggle('is-overflowing', cells.scrollWidth > cells.clientWidth + 1);
}
function renderStats() {
  const bar = qs('#stats-bar');
  const cells = qs('#stats-cells');
  if (!bar || !cells) return;
  const ui = (state.settings && state.settings.ui) || {};

  // 非模型库视图（打印回执 / 重复文件 / 同款变体 / 损坏文件）不显示模型库统计条：
  // 这些格子是模型库的筛选器，在别的视图里点了没有任何效果，数字也和当前内容对不上。
  // 签名一并清空，回到模型库时要重新画一遍，不能因为「数据没变」而留着空白。
  if (state.contentMode !== 'normal' && state.contentMode !== 'sliced') {
    if (!bar.hidden || cells.innerHTML) {
      cells.innerHTML = '';
      cells.hidden = true;
      bar.hidden = true;
    }
    lastStatsSig = '';
    lastSlicedStatsSig = '';
    syncBulkbar();
    return;
  }

  // 27 · 切片模型统计：全部静态展示，不能套用模型库的按状态筛选。
  if (state.contentMode === 'sliced') {
    const ss = state.slicedStats || {};
    const sig = JSON.stringify([ui.showStats !== false, ss.total, ss.totalPlates,
      ss.totalSize, ss.printers && ss.printers.length, ss.totalWeightG]);
    if (sig === lastSlicedStatsSig) { syncBulkbar(); return; }
    lastSlicedStatsSig = sig;
    if (ui.showStats === false || !ss.total) {
      cells.innerHTML = '';
      cells.hidden = true;
      bar.hidden = true;
      syncBulkbar();
      return;
    }
    const list = [
      { value: ss.total || 0, label: tr('切片文件'), accent: true },
      { value: ss.totalPlates || 0, label: tr('切片盘数') },
      { value: fmtBytes(ss.totalSize || 0), label: tr('占用空间') },
      { value: (ss.printers || []).length || 0, label: tr('适用打印机') },
      { value: Number(ss.totalWeightG) > 0 ? Number(ss.totalWeightG).toFixed(1) + ' g' : '—', label: tr('耗材预估') },
    ];
    cells.innerHTML = list.map((c) =>
      '<div class="stat' + (c.accent ? ' accent' : '') + ' is-static">' +
        '<span class="stat-value">' + escapeHtml(String(c.value)) + '</span>' +
        '<span class="stat-label">' + escapeHtml(c.label) + '</span>' +
      '</div>').join('');
    cells.hidden = false;
    bar.hidden = false;
    syncStatsOverflow();
    syncBulkbar();
    return;
  }

  const s = state.stats || {};
  // 统计条每次刷新都重建节点；数据与显隐开关都没变就直接跳过（勾选态由 syncBulkbar 负责）
  const sig = JSON.stringify([ui.showStats !== false, ui.statsHidden || null, s.total, s.totalSize, s.stlCount, s.glbCount, s.stepCount,
    s.byPrintStatus, s.favorites, s.duplicates, s.missing,
    state.query.smart, state.query.keyword, state.query.categoryId,
    state.query.tagIds, state.query.folderId, state.query.drive, state.query.favoritesOnly,
    state.query.ratingMin, state.query.printStatuses, state.query.statuses, state.query.format]);
  if (sig === lastStatsSig) { syncBulkbar(); return; }
  lastStatsSig = sig;
  if (ui.showStats === false || !(s.total || s.stlCount || s.glbCount || s.stepCount)) {
    cells.innerHTML = '';
    cells.hidden = true;
    bar.hidden = true;
    syncBulkbar();          // 「删除勾选」跟着统计条一起隐藏，避免半截操作区
    return;
  }
  const by = s.byPrintStatus || {};
  const prevValues = lastStatValues || {};
  const candidates = [
    { key: 'total', value: s.total || 0, label: tr('模型总数'), accent: true },
    { key: 'size', value: fmtBytes(s.totalSize || 0), label: tr('占用空间') },
    { key: 'unprinted', value: by.unprinted || 0, label: tr('未打印') },
    { key: 'queued', value: by.queued || 0, label: tr('待打印') },
    { key: 'printed', value: by.printed || 0, label: tr('已完成') },
    { key: 'favorites', value: s.favorites || 0, label: tr('收藏') },
  ];
  if (s.duplicates) candidates.push({ key: 'duplicates', value: s.duplicates, label: tr('重复文件') });
  candidates.push({ key: 'stl', value: s.stlCount || 0, label: tr('STL 模型') });
  candidates.push({ key: 'glb', value: s.glbCount || 0, label: tr('GLB 模型') });
  candidates.push({ key: 'step', value: s.stepCount || 0, label: tr('STP 模型') });
  const list = candidates.filter((c) => isStatItemVisible(ui, c.key));
  if (!list.length) {
    cells.innerHTML = '';
    cells.hidden = true;
    bar.hidden = true;
    syncBulkbar();
    return;
  }
  // 失效记录不再出现在主页面（含这个计数）：文件被删掉后列表里直接消失即可。
  // 需要清理 / 重新定位时走侧栏「失效文件」维护视图。
  // 数字变了就轻弹一下：扫描/分类/删除之后，用户能立刻看到「哪一项动了」。
  // 只在 full 档给动画（CSS 侧用 data-motion-effective 短路），reduced/off 不动。
  const nextValues = {};
  cells.innerHTML = list.map((c) => {
    nextValues[c.label] = c.value;
    const prev = prevValues[c.label];
    const changed = prev !== undefined && String(prev) !== String(c.value);
    const active = c.key !== 'size' && statFilterActive(c.key);
    const cls = 'stat' + (c.accent ? ' accent' : '') + (changed ? ' bump' : '')
      + (active ? ' is-active' : '') + (c.key === 'size' ? ' is-static' : '')
      + (c.key === 'stl' ? ' stat-stl' : (c.key === 'glb' ? ' stat-glb' : (c.key === 'step' ? ' stat-step' : '')));
    if (c.key === 'size') {
      return '<div class="' + cls + '"><span class="stat-value">' + escapeHtml(String(c.value)) +
        '</span><span class="stat-label">' + escapeHtml(c.label) + '</span></div>';
    }
    const tip = c.key === 'stl'
      ? (active ? tr('再次点击恢复全部模型') : tr('只显示 STL 模型'))
      : (c.key === 'glb'
        ? (active ? tr('再次点击恢复全部模型') : tr('只显示 GLB 模型'))
        : (c.key === 'step'
          ? (active ? tr('再次点击恢复全部模型') : tr('只显示 STP/STEP 模型'))
          : (tr('按「') + c.label + tr('」筛选'))));
    return '<button type="button" class="' + cls + '" data-stat-filter="' + escapeHtml(c.key) +
      '" aria-pressed="' + (active ? 'true' : 'false') + '" title="' +
      escapeHtml(tip) + '">' +
      '<span class="stat-value">' + escapeHtml(String(c.value)) + '</span>' +
      '<span class="stat-label">' + escapeHtml(c.label) + '</span></button>';
  }).join('');
  lastStatValues = nextValues;
  cells.hidden = false;
  bar.hidden = false;
  syncStatsOverflow();
  syncBulkbar();            // 勾选状态可能已变：刷新右上角「删除勾选」
}

// ---------- 空状态 / 状态栏 ----------
function renderContentError() {
  const content = qs('#content');
  if (!content) return;
  content.className = 'content-error';
  content.innerHTML =
    '<div class="content-error-card" role="alert">' +
      '<span class="content-error-icon"><svg><use href="#i-alert"/></svg></span>' +
      '<div><h3>' + escapeHtml(tr('模型库加载失败')) + '</h3>' +
        '<p>' + escapeHtml(tr('请检查数据目录是否可访问，或点击重试。')) + '</p></div>' +
      '<button type="button" class="btn btn-primary btn-sm" data-content-retry>' + escapeHtml(tr('重试')) + '</button>' +
    '</div>';
  const empty = qs('#empty-state');
  if (empty) empty.hidden = true;
}

function bindContentError() {
  const content = qs('#content');
  if (!content) return;
  content.addEventListener('click', (e) => {
    const retry = e.target && e.target.closest ? e.target.closest('[data-content-retry]') : null;
    if (!retry) return;
    e.preventDefault();
    emitRefresh('retry');
  });
}

if (typeof window !== 'undefined') {
  // 走查钩子：只读渲染用，不写库；自动化探针可验证错误态/骨架，不影响正常用户路径。
  window.__printshelfShowContentError = renderContentError;
}

function updateEmptyState() {
  const empty = qs('#empty-state');
  if (!empty) return;
  const content = qs('#content');
  const addBtn = qs('#empty-add');
  const demoBtn = qs('#empty-demo');
  const pickBtn = qs('#empty-models-add');
  const setAddLabel = (text) => {
    const span = addBtn && addBtn.querySelector('span');
    if (span) span.textContent = text;
    else if (addBtn) addBtn.textContent = text;
  };
  if (state.contentMode === 'sliced') {
    const hasFolder = !!(state.slicedFolders && state.slicedFolders.length);
    const isSearching = !!(state.query.keyword || '').trim();
    const isEmpty = (state.slicedTotal || 0) === 0;
    if (!isEmpty) {
      empty.hidden = true;
      if (content) content.hidden = false;
      return;
    }
    empty.hidden = false;
    if (content) content.hidden = false;
    const title = qs('#empty-title');
    const desc = qs('#empty-desc');
    if (title) {
      title.textContent = isSearching ? tr('没有符合条件的切片')
        : (hasFolder ? tr('这个切片目录里还没有文件') : tr('还没有切片模型'));
    }
    if (desc) {
      desc.textContent = isSearching
        ? tr('试试清除搜索，或换一个文件名 / 打印机 / 耗材关键词。')
        : (hasFolder
          ? tr('目录里目前没有 .gcode 或 .gcode.3mf 文件；放入切片文件后点「重新扫描」。')
          : tr('添加一个存放 .gcode / .gcode.3mf 的文件夹，PrintShelf 会索引它们，供后续直接发送到打印机。'));
    }
    if (addBtn) {
      addBtn.hidden = false;
      setAddLabel(tr('添加切片文件夹'));
    }
    if (demoBtn) {
      demoBtn.hidden = !hasFolder;
      demoBtn.textContent = tr('重新扫描');
    }
    if (pickBtn) pickBtn.hidden = true;
    let clearBtn = qs('#empty-clear');
    if (!clearBtn) {
      const actions = qs('.empty-actions', empty);
      if (actions) {
        clearBtn = document.createElement('button');
        clearBtn.id = 'empty-clear';
        clearBtn.type = 'button';
        clearBtn.className = 'btn btn-primary';
        clearBtn.addEventListener('click', () => window.dispatchEvent(new CustomEvent('shelf:clearfilters')));
        actions.appendChild(clearBtn);
      }
    }
    if (clearBtn) {
      clearBtn.hidden = !isSearching;
      clearBtn.className = 'btn btn-primary';
      clearBtn.textContent = tr('清除搜索');
    }
    return;
  }

  const isEmpty = state.total === 0 && state.contentMode === 'normal';
  if (!isEmpty) {
    empty.hidden = true;
    if (content) content.hidden = false;
    return;
  }
  empty.hidden = false;
  if (content) content.hidden = false;
  // 从切片模块回来时，恢复空状态按钮的模型语义
  if (addBtn) setAddLabel(tr('添加模型文件夹'));
  if (demoBtn) demoBtn.textContent = tr('扫描工作区示例');
  const everAdded = (state.folders && state.folders.length > 0) ||
    (state.stats && ((state.stats.total || 0) > 0 || (state.stats.stlCount || 0) > 0 || (state.stats.glbCount || 0) > 0 || (state.stats.stepCount || 0) > 0));
  const stlHint = !!(state.stats && state.stats.stlCount > 0 && state.query.smart === 'all' && !state.query.format);
  const glbHint = !!(state.stats && state.stats.glbCount > 0 && state.query.smart === 'all' && !state.query.format);
  const stepHint = !!(state.stats && state.stats.stepCount > 0 && state.query.smart === 'all' && !state.query.format);
  const never = !everAdded;
  // 停在某个空分类上：这里正是「手动添加」该出现的地方
  const catId = state.query.categoryId;
  const cat = catId ? (state.categories || []).find((c) => c.id === catId) : null;
  const catEmpty = !!cat && !never && state.contentMode === 'normal';
  const title = qs('#empty-title');
  const desc = qs('#empty-desc');
  if (title) {
    title.textContent = never ? tr('这里还没有模型')
      : (catEmpty ? '「' + cat.name + tr('」里还没有模型') : tr('没有符合条件的模型'));
  }
  if (desc) {
    desc.textContent = never
      ? tr('添加一个本机文件夹，PrintShelf 会自动扫描其中的 .3mf 文件并生成缩略图。')
      : (catEmpty
        ? tr('点下面的按钮，在完整列表里勾选要加入的模型；也可以在「全部模型」里把卡片直接拖到这个分类上。')
        : (stlHint
          ? tr('STL 文件默认不混在「全部模型」里，点击上方统计栏中的「STL 模型」按钮即可查看。')
          : (glbHint
            ? tr('GLB 文件默认不混在「全部模型」里，点击上方统计栏中的「GLB 模型」按钮即可查看。')
            : (stepHint
              ? tr('STP/STEP 文件默认不混在「全部模型」里，点击上方统计栏中的「STP 模型」按钮即可查看。')
              : tr('试试清除筛选条件，或更换搜索关键词。')))));
  }
  if (addBtn) addBtn.hidden = !never;
  if (demoBtn) demoBtn.hidden = !never;
  if (pickBtn) pickBtn.hidden = !catEmpty;
  let clearBtn = qs('#empty-clear');
  if (!clearBtn) {
    const actions = qs('.empty-actions', empty);
    if (actions) {
      clearBtn = document.createElement('button');
      clearBtn.id = 'empty-clear';
      clearBtn.type = 'button';
      clearBtn.className = 'btn btn-primary';
      clearBtn.textContent = tr('清除筛选');
      clearBtn.addEventListener('click', () => {
        // 停在空分类上时只退出分类筛选，保留其它条件不动
        if (state.query.categoryId && state.contentMode === 'normal' && !state.query.keyword) {
          setState({ query: { ...state.query, categoryId: null } }, 'query');
          emitRefresh('empty-all');
          return;
        }
        window.dispatchEvent(new CustomEvent('shelf:clearfilters'));
      });
      actions.appendChild(clearBtn);
    }
  }
  // 空分类时主按钮是「手动添加模型」，把「清除筛选」降级为次要按钮
  if (clearBtn) {
    clearBtn.hidden = never;
    clearBtn.className = catEmpty ? 'btn btn-ghost' : 'btn btn-primary';
    clearBtn.textContent = catEmpty ? tr('看看全部模型') : tr('清除筛选');
  }
}
if (typeof window !== 'undefined') {
  // 只读测试钩子：配合 __printshelfSetItems 验证空库引导，不参与正常业务。
  window.__printshelfUpdateEmptyState = updateEmptyState;
  window.__printshelfForceEmptyLibrary = () => {
    state.total = 0;
    state.folders = [];
    state.stats = Object.assign({}, state.stats, { total: 0 });
    updateEmptyState();
  };
}
function updateStatusBar() {
  const text = qs('#status-text');
  if (text) {
    const label = state.scanning ? tr('正在扫描…') : (!hasShelf ? tr('未连接本地服务') : tr('就绪'));
    text.innerHTML = '<span class="status-dot"></span>' + escapeHtml(label);
  }
  const sel = qs('#status-selection');
  if (sel) sel.textContent = state.selection.size ? tr('已选 ') + state.selection.size + tr(' 项') : '';
  const count = qs('#status-count');
  if (count) {
    if (state.contentMode === 'receipts') {
      // 回执 id 和模型 id 是两套口径，底栏不能继续写「共 N 个模型」
      count.textContent = tr('共 ') + receiptsCount() + tr(' 条回执');
      return;
    }
    if (state.contentMode === 'sliced') {
      count.textContent = tr('共 ') + (state.slicedTotal || 0) + tr(' 个切片')
        + (state.query.keyword ? tr(' · 已筛选') : '');
      return;
    }
    const special = (state.contentMode === 'duplicates' || state.contentMode === 'variants')
      ? state.specialMeta : null;
    count.textContent = special
      ? tr('共 ') + special.groups + tr(' 组 · ') + special.files + tr(' 个文件')
      : tr('共 ') + state.total + tr(' 个模型');
  }
}
function leaveDeviceHub() {
  closeDeviceHub();
  renderSidebar();
}

function onState(_s, reason) {
  if (reason === 'selection') updateStatusBar();
  if (reason === 'nav') renderSidebar();
  if (reason === 'query' && isDeviceHubOpen()) { closeDeviceHub(); renderSidebar(); }
  if (reason === 'query' && isWorkshopOpen()) { closeWorkshop(); renderSidebar(); }
}

// ---------- 标题栏 / 空状态按钮 ----------
function bind(id, evt, fn) {
  const el = qs(id);
  if (el) el.addEventListener(evt, fn);
}
/** 顶栏中英切换按钮：中文界面显示「中」，英文界面显示 EN。 */
function updateLanguageButton() {
  const btn = document.getElementById('btn-language');
  if (!btn) return;
  const en = getLanguage() === 'en-US';
  const label = btn.querySelector('#lang-label');
  if (label) label.textContent = en ? 'EN' : '中';
  btn.setAttribute('title', tr(en ? 'language.switchToZh' : 'language.switchToEn'));
  // 按钮内部已有「中/EN + 切换语言」可见文案，让可访问名称直接来自内容，
  // 避免 aria-label="Language" 与可见文字不一致（axe: label-content-name-mismatch）。
  btn.removeAttribute('aria-label');
}

async function toggleLanguage() {
  const next = getLanguage() === 'en-US' ? 'zh-CN' : 'en-US';
  try {
    await api.settingsUpdate({ ui: { language: next } });
    setLanguage(next);
    // 模块顶层有预设文案（菜单、设置 tab、引导步骤等），整页重载才能保证它们也切过去。
    updateLanguageButton();
    setTimeout(() => { api.win('reload').catch(() => {}); }, 80);
  } catch (_) { /* api 层已统一提示 */ }
}

function bindTitlebar() {
  bind('#btn-language', 'click', toggleLanguage);
  // 更多菜单（窄屏才出现）：面板里的条目只是转发点击，逻辑仍在原按钮上。
  // 文字标签要跟语言走：标题栏只有图标，菜单里是文字。
  const moreBtn = qs('#btn-app-more');
  const morePanel = qs('#app-more-panel');
  const setMoreOpen = (open) => {
    if (!moreBtn || !morePanel) return;
    morePanel.hidden = !open;
    moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  const rouletteLabel = qs('#app-more-roulette');
  if (rouletteLabel) rouletteLabel.textContent = tr('打印轮盘：随机挑一个未打印模型').split(/[：:]/)[0].trim();
  if (moreBtn && morePanel) {
    bind('#btn-app-more', 'click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setMoreOpen(morePanel.hidden);
    });
    morePanel.addEventListener('click', (e) => {
      const item = e.target && e.target.closest ? e.target.closest('[data-more-for]') : null;
      if (!item) return;
      const target = document.getElementById(item.dataset.moreFor);
      setMoreOpen(false);
      // 被隐藏的原按钮照样能收到 click：display:none 的元素点击事件不会被触发，
      // 所以这里直接调用它的监听逻辑——用 dispatchEvent 走一遍，保证绑定生效。
      if (target) target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    document.addEventListener('click', (e) => {
      if (morePanel.hidden) return;
      if (moreBtn.contains(e.target) || morePanel.contains(e.target)) return;
      setMoreOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !morePanel.hidden) setMoreOpen(false);
    });
    // 窗口变宽后这个入口会被 CSS 藏起来，面板不能留着悬空
    window.addEventListener('resize', () => { if (!morePanel.hidden) setMoreOpen(false); });
  }
  bind('#btn-quick-add', 'click', quickAdd);
  bind('#empty-add', 'click', quickAdd);
  bind('#empty-demo', 'click', addDemo);
  // 空分类页的「手动添加模型」：打开可搜索多选弹窗
  bind('#empty-models-add', 'click', () => {
    const id = state.query.categoryId;
    if (id) Promise.resolve(pickModelsForCategory(id)).catch(() => {});
  });
  bind('#btn-scan', 'click', () => startScan(false));
  bind('#btn-roulette', 'click', roulette);
  bind('#btn-theme', 'click', toggleTheme);
  bind('#btn-settings', 'click', () => openSettings());
  bind('#btn-filaments', 'click', () => { if (isFilamentsOpen()) closeFilaments(); else openFilaments(); });
  bind('#btn-win-min', 'click', () => api.win('min').catch(() => {}));
  bind('#btn-win-max', 'click', () => api.win('max').catch(() => {}));
  bind('#btn-win-close', 'click', () => api.win('close').catch(() => {}));
  // 数据目录入口保留在状态栏 #status-datadir；侧栏 #btn-data-dir 已移除（侧栏精简）
  bind('#status-datadir', 'click', () => api.openDataDir().catch(() => {}));
  bind('#sidebar-toggle', 'click', toggleSidebar);
}
async function reloadFolders() {
  try {
    const list = await api.folders();
    setState({ folders: list || [] }, 'folders');
  } catch (_) { /* api 层已统一提示 */ }
}
async function quickAdd() {
  try {
    const dir = await api.pickFolder();
    if (!dir) return;
    if (state.contentMode === 'sliced') {
      const folder = await api.slicedFolderAdd(dir);
      emitToast('success', tr('已添加切片目录：') + dir);
      setState({
        slicedFolders: folder && folder.id
          ? [...(state.slicedFolders || []).filter((f) => f.id !== folder.id), folder]
          : state.slicedFolders,
      }, 'sliced-folders');
      emitRefresh('sliced-folders');
      await api.slicedScan({});
      return;
    }
    await api.folderAdd(dir);
    emitToast('success', tr('已添加目录：') + dir);
    await reloadFolders();
    emitRefresh('folders');
    await api.scanStart({});
  } catch (_) { /* api 层已统一提示 */ }
}
async function addDemo() {
  try {
    if (state.contentMode === 'sliced') {
      await api.slicedScan({ force: true });
      emitToast('success', tr('切片目录已重新扫描'));
      emitRefresh('sliced-scan');
      return;
    }
    // 不再硬编码开发机路径：让用户自己选目录
    const dir = await api.pickFolder();
    if (!dir) return;
    await api.folderAdd(dir);
    emitToast('success', tr('已添加示例目录'));
    await reloadFolders();
    emitRefresh('folders');
    await api.scanStart({});
  } catch (_) { /* api 层已统一提示 */ }
}
function setScanBtnSpinning(on) {
  const btn = qs('#btn-scan');
  if (btn) btn.classList.toggle('is-scanning', !!on);
}

function abortScanVortex() {
  if (!scanVortex) return;
  scanVortex = null;
  scanVortexDeferredRefresh = false;
  cancelScanVortex();
  setScanBtnSpinning(false);
}

async function warmVisibleCardThumbs(content, maxWaitMs = 130) {
  if (!content) return;
  const imgs = qsa('.card .card-img', content).slice(0, 24);
  const waits = [];
  for (const img of imgs) {
    const ds = img.getAttribute('data-src');
    if (ds) {
      img.removeAttribute('data-src');
      img.loading = 'eager';
      img.src = ds;
    }
    if (!img.complete && (img.currentSrc || img.getAttribute('src'))) {
      waits.push(imageReady(img));
    }
  }
  if (waits.length) {
    await Promise.race([
      Promise.all(waits),
      new Promise((resolve) => setTimeout(resolve, maxWaitMs)),
    ]);
  }
}

async function completeScanVortex(report) {
  const v = scanVortex;
  if (!v || v.finishing || v.cancelled) return;
  v.finishing = true;
  const r = report || {};
  try {
    // 情况 1（机械硬盘/长扫描）：已超出最短时长，立刻进入甩飞归位；
    // 情况 2（快速扫描/无变化）：走完紧凑顺滑的固定聚拢+旋转节奏再甩飞归位。
    await v.waitMinOrbit();
    if (v.cancelled || scanVortex !== v) return;

    // 只有真的发生新增/更新/失效，才静默重查库并更新隐藏在漩涡下的真实网格；
    // 无变化时 0 次 IPC、0 次 DOM 重建，旋转无缝衔接果冻甩飞，彻底零卡顿。
    const hasChanges = !!(r.added || r.updated || r.missing);
    v.releasing = true;
    if (hasChanges) {
      dropViewSnapshots();
      while (refreshRunning) {
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      if (v.cancelled || scanVortex !== v) return;
      const content = qs('#content');
      // 新增 3MF 时先回到顶部再刷新网格，保证 renderGrid 保持 scrollTop=0 且前排新卡就位
      if (r.added > 0 && content) content.scrollTop = 0;
      await doRefresh('scan:vortex');
      if (v.cancelled || scanVortex !== v) return;
      await warmVisibleCardThumbs(content, 130);
    }
    if (v.cancelled || scanVortex !== v) return;
    scanVortexDeferredRefresh = false;
    await v.release();
  } finally {
    const needFollowup = scanVortexDeferredRefresh;
    if (scanVortex === v) {
      scanVortex = null;
      scanVortexDeferredRefresh = false;
    }
    state.scanning = false;
    setScanBtnSpinning(false);
    hideScanProgress();
    updateStatusBar();
    if (needFollowup) scheduleRefresh('deferred-after-scan');
  }
}

async function startScan(force) {
  try {
    if (state.contentMode === 'sliced') {
      // 切片扫描进度由 sliced 视图自己的进度条接收，不能复用模型扫描条；
      // 模型扫描条没有对应的 sliced:done 事件，用过一次就会一直停在 100%。
      await api.slicedScan({ force: !!force });
      emitRefresh('sliced-scan');
      return;
    }
    if (state.scanning || isScanVortexActive()) return;
    state.scanning = true;
    setScanBtnSpinning(true);
    updateStatusBar();

    // 模型库网格视图下启动「卡片聚拢旋转 + 果冻 Q 弹甩飞归位」，
    // 不弹出顶部 #scan-progress 进度条，彻底消除卡片墙上下跳动与闪屏卡顿。
    const content = qs('#content');
    const canVortex = state.contentMode === 'normal' && state.view === 'grid' && !isFarmMode() && !isDeviceHubOpen() && !isWorkshopOpen();
    const v = canVortex ? startScanVortex(content) : null;
    if (v && v.active) {
      scanVortex = v;
      scanVortexDeferredRefresh = false;
      hideScanProgress();
    } else {
      showScanProgress(0, tr('正在扫描…'));
    }

    const res = await api.scanStart({ force: !!force });
    // api.scanStart 异步派发扫描任务，真正结束以 scan:done 事件为准；
    // 只有未启动成功（如已在扫描中）才需要在这里收尾。
    if (res && res.started === false) {
      if (scanVortex) {
        completeScanVortex({});
      } else {
        state.scanning = false;
        setScanBtnSpinning(false);
        hideScanProgress();
        updateStatusBar();
      }
    }
  } catch (_) {
    if (scanVortex) {
      completeScanVortex({});
    } else {
      state.scanning = false;
      setScanBtnSpinning(false);
      hideScanProgress();
      updateStatusBar();
    }
  }
}
async function roulette() {
  try {
    const m = await api.roulette();
    if (m && m.id) Promise.resolve(openDetail(m.id)).catch(() => {});
    else emitToast('info', tr('没有可挑选的未打印模型'));
  } catch (_) { /* api 层已统一提示 */ }
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  const next = cur === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  setState({ theme: next }, 'theme');
  api.settingsUpdate({ ui: { theme: next } }).catch(() => {});
}
// ---------- 扫描进度 ----------
function bindScanProgress() {
  window.addEventListener('shelf:scanprogress', (e) => {
    const d = (e && e.detail) || {};
    // 卡片漩涡接管扫描反馈期间：绝不弹出 #scan-progress 推动布局，等 scan:done（或取消/出错）统一甩飞收尾
    if (scanVortex && !scanVortex.cancelled) {
      if (d.done || d.phase === 'cancelled' || d.phase === 'error') {
        completeScanVortex(d.report || {});
      }
      return;
    }
    // scanner 的最后一帧是 phase='done'，而 scan:done 事件可能比它晚到；
    // 只认 d.done 会让「扫描完成 100%」的进度条一直挂在页面上。
    if (d.done || d.phase === 'done' || d.phase === 'cancelled' || d.phase === 'error' || d.phase === 'idle' || d.running === false) {
      state.scanning = false;
      setScanBtnSpinning(false);
      hideScanProgress();
      updateStatusBar();
      return;
    }
    state.scanning = true;
    setScanBtnSpinning(true);
    const pct = clamp(d.percent || 0, 0, 100);
    showScanProgress(pct, d.message || tr('正在扫描…'));
    updateStatusBar();
  });
}
function showScanProgress(pct, label) {
  const box = qs('#scan-progress');
  if (!box) return;
  box.hidden = false;
  const l = qs('#scan-label'); if (l) l.textContent = label;
  const bar = qs('#scan-bar'); if (bar) bar.style.width = pct + '%';
  const pc = qs('#scan-percent'); if (pc) pc.textContent = Math.round(pct) + '%';
}
function hideScanProgress() {
  const box = qs('#scan-progress');
  if (box) box.hidden = true;
}

// ---------- 拖拽添加目录 ----------
function bindDragDrop() {
  const mask = qs('#drag-mask');
  let depth = 0;
  // 只接管「从资源管理器拖进来的文件」；卡片拖拽到侧栏分类属于内部移动，不能让遮罩弹出来
  // 注意：拖卡片时 dataTransfer.types 里也会有 'Files'（Chromium 把卡片里的 <img> 当文件塞进去了），
  // 只判 Files 会让库内拖动弹出「松开即可添加」的导入遮罩。
  // 判定优先级：
  //   ① 带我们自己类型的一定是库内拖动（最可靠，和时间无关）；
  //   ② 其次是 dragstart 打的 body 标记（兜底，防止某些实现不带自定义类型）；
  //   ③ 都没有才按 Files 当作外部导入。
  const INTERNAL_TYPE = 'application/x-shelf-ids';
  const hasFiles = (e) => {
    const t = e.dataTransfer && e.dataTransfer.types;
    if (!t) return false;
    if (Array.prototype.indexOf.call(t, INTERNAL_TYPE) >= 0) return false;
    if (document.body.classList.contains('drag-holding-card')) return false;
    return Array.prototype.indexOf.call(t, 'Files') >= 0;
  };
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    if (mask) mask.hidden = false;
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = Math.max(0, depth - 1);
    if (depth === 0 && mask) mask.hidden = true;
  });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    depth = 0;
    if (mask) mask.hidden = true;
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    const dirs = new Set();
    for (const f of Array.from(files)) {
      const p = f.path || '';   // Electron 下 File.path 可用
      if (!p) continue;
      if (/\.(3mf|stl|glb|stp|step)$/i.test(p)) {
        dirs.add(p.replace(/[\\/][^\\/]*$/, '') || p); // 模型文件取其父目录
      } else {
        dirs.add(p);
      }
    }
    if (!dirs.size) {
      emitToast('warn', tr('无法识别拖入的路径，请在桌面应用中拖入文件夹或模型文件'));
      return;
    }
    try {
      for (const d of dirs) await api.folderAdd(d);
      emitToast('success', tr('已添加 ') + dirs.size + tr(' 个目录'));
      await reloadFolders();
      emitRefresh('folders');
      await api.scanStart({});
    } catch (_) { /* api 层已统一提示 */ }
  });
}

// ---------- 全局快捷键 ----------
function isTyping(t) {
  if (!t) return false;
  const tag = (t.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable === true;
}
function targetIds() {
  if (state.selection.size) return Array.from(state.selection);
  if (state.activeId) return [state.activeId];
  return [];
}
function focusSearch() {
  const el = qs('#search-input');
  if (el) { el.focus(); el.select(); }
}
async function renameActive() {
  const ids = targetIds();
  if (ids.length !== 1) { emitToast('info', tr('请选中单个模型后重命名')); return; }
  const m = (state.items || []).find((x) => x && x.id === ids[0]);
  const old = m ? (m.title || m.fileName || '') : '';
  let name;
  try {
    name = await promptDialog({ title: tr('重命名模型'), label: tr('名称'), value: old, confirmText: tr('保存') });
  } catch (_) { return; }
  if (name == null || !name.trim()) return;
  api.rename(ids[0], name.trim()).then(() => emitRefresh('rename')).catch(() => {});
}
function toggleFav() {
  const ids = targetIds();
  if (!ids.length) return;
  const m = (state.items || []).find((x) => x && x.id === ids[0]);
  api.bulk(ids, { favorite: m ? !m.favorite : true }).then(() => emitRefresh('fav')).catch(() => {});
}
function openInSlicer() {
  const ids = targetIds();
  if (!ids.length) return;
  openModelsWithChoice(ids)
    .then(() => emitRefresh('opened'))
    .catch(() => {});
}
function openPreview() {
  const ids = (state.items || []).map((m) => m.id);
  if (!ids.length) return;
  let idx = 0;
  const anchor = state.activeId || (state.selection.size ? Array.from(state.selection)[0] : null);
  if (anchor) { const i = ids.indexOf(anchor); if (i >= 0) idx = i; }
  openLightbox(ids, idx);
}
async function removeTargets() {
  const ids = targetIds();
  if (!ids.length) return;
  const names = ids.map((id) => {
    const m = (state.items || []).find((x) => x && x.id === id);
    return m ? (m.path || m.fileName || id) : id;
  });
  let ok = false;
  try {
    ok = await confirmDialog({
      title: tr('移出索引'),
      message: tr('确定把选中的 ') + ids.length + tr(' 个模型移出索引吗？磁盘文件不会被删除。'),
      detail: tr('以下路径将从模型库移除：'),
      items: names, danger: true, confirmText: tr('移出索引'),
    });
  } catch (_) { return; }
  if (!ok) return;
  api.remove(ids).then(() => emitRefresh('remove')).catch(() => {});
}
function rate(n) {
  const ids = targetIds();
  if (!ids.length) return;
  api.bulk(ids, { rating: n }).then(() => emitRefresh('rating')).catch(() => {});
}
// 全局撤销：兼容 bulkbar 的 {ids,before,fields} 快照、{undo}、{ids,patch}，其余交给 api.undo()
async function globalUndo() {
  const stack = state.undoStack;
  if (!Array.isArray(stack) || !stack.length) {
    emitToast('info', tr('没有可撤销的操作'));
    return;
  }
  const entry = stack.pop();
  let done = true;
  try {
    if (entry && typeof entry.undo === 'function') {
      const r = await entry.undo();
      if (r && r.ok === false) done = false;
    } else if (entry && entry.before && Array.isArray(entry.ids)) {
      if (Array.isArray(entry.fields) && entry.fields.length === 0) {
        // 移出索引：由后端 undo 恢复记录；ok:false 表示后端已没有对应快照
        const r = await api.undo();
        if (r && r.ok === false) done = false;
      } else {
        for (const id of entry.ids) {
          const b = entry.before[id];
          if (b) await api.update(id, b);
        }
      }
    } else if (entry && entry.ids && entry.patch) {
      await api.bulk(entry.ids, entry.patch);
    } else {
      const r = await api.undo();
      if (r && r.ok === false) done = false;
    }
  } catch (_) {
    done = false;   // api 层已统一提示
  }
  const diag = (typeof window !== 'undefined')
    ? (window.__printshelfUndo = window.__printshelfUndo || {}) : null;
  if (!done) {
    // 撤销没有真正生效：不弹「已撤销」，条目放回栈，避免吞掉可撤销操作
    if (diag) diag.globalNoop = (diag.globalNoop || 0) + 1;
    stack.push(entry);
    return;
  }
  if (diag) diag.globalDone = (diag.globalDone || 0) + 1;
  emitToast('success', tr('已撤销'));
  emitRefresh('undo');
}
function closeAppMore() {
  const panel = qs('#app-more-panel');
  const btn = qs('#btn-app-more');
  if (!panel || panel.hidden) return false;
  panel.hidden = true;
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.focus();
  }
  return true;
}
function handleEsc(e) {
  // 逐层关闭：自建表单 > 向导 > 灯箱 > 弹窗 > 菜单 > 设置 > 详情 > 清空选择，只关一层。
  if (typeof window !== 'undefined') {
    const d = (window.__printshelfKeys = window.__printshelfKeys || {});
    d.escSeen = (d.escSeen || 0) + 1;
  }
  // 「更多」是标题栏里的一层浮层：先于详情/选择关闭，避免 Esc 一次退两层。
  if (closeAppMore()) {
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  // 设备页 promptForm 自建的 .ow-backdrop 不在 modal 栈里：先取消它并截断事件，
  // 否则会连底下的设备面板一起关掉（表单还留在屏幕上）。
  if (isPromptFormOpen()) {
    e.preventDefault();
    e.stopImmediatePropagation();
    cancelPromptForm();
    return;
  }
  if (isOnboardingOpen()) return; // 向导自己处理 Esc（避免同一次按键关掉两层）
  if (isLightboxOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeLightbox(); return; }
  if (isModalOpen()) {
    // 有弹窗时交给 modal.js 自己的捕获监听：它按栈只关顶层。
    // 这里不能 stopImmediatePropagation，也不能 closeAllModals（那样会一次关掉整栈）。
    e.preventDefault();
    return;
  }
  if (isMenuOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeMenu(); return; }
  if (isStackPopoverOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeStackPopover(); return; }
  if (isBambuAccountOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeBambuAccount(); return; }
  if (isDevicesOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeDevices(); return; }
  if (isDeviceHubOpen()) { e.preventDefault(); e.stopImmediatePropagation(); leaveDeviceHub(); return; }
  if (isWorkshopModalOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeWorkshopModal(); return; }
  if (isWorkshopOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeWorkshop(); renderSidebar(); return; }
  if (isFilamentsOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeFilaments(); return; }
  if (isSettingsOpen()) { e.preventDefault(); e.stopImmediatePropagation(); closeSettings(); return; }
  if (isEditMode()) { e.preventDefault(); e.stopImmediatePropagation(); exitEditMode(); return; }
  if (state.activeId) { e.preventDefault(); e.stopImmediatePropagation(); closeDetail(); return; }
  e.preventDefault();
  e.stopImmediatePropagation();
  window.dispatchEvent(new CustomEvent('shelf:selectionclear'));
  if (isTyping(e.target) && document.activeElement && document.activeElement.blur) {
    document.activeElement.blur();
  }
}
/**
 * 是否有弹窗 / 浮层打开。除 Esc 外，只要有一个打开，
 * 单键与 Ctrl/Alt+单键都不触发后台动作（含 Ctrl+Z，交给输入框或弹窗自己的原生处理）。
 */
function isOverlayOpen() {
  return isFarmMode() || isModalOpen() || isPromptFormOpen() || isSettingsOpen() || isDevicesOpen() ||
    isDeviceHubOpen() || isWorkshopOpen() || isFilamentsOpen() || isLightboxOpen() || isOnboardingOpen() || isMenuOpen() ||
    isBambuAccountOpen();
}
function onKey(e) {
  const typing = isTyping(e.target);
  const k = (e.key || '').toLowerCase();

  // Esc 是唯一的例外：逐层关闭由 handleEsc 统一处理
  if (e.key === 'Escape') { handleEsc(e); return; }
  // 卡片自己用 Space 勾选（grid.js 的卡片级键盘契约）。全局 Space 是「看大图」，
  // 但焦点在卡片上时应优先勾选，否则每勾一次都会弹一次灯箱。
  if ((e.key === ' ' || e.key === 'Spacebar') && e.target && e.target.closest && e.target.closest('.card')) return;
  if (isOverlayOpen()) {
    if (typeof window !== 'undefined') {
      const d = (window.__printshelfKeys = window.__printshelfKeys || {});
      d.blocked = (d.blocked || 0) + 1;
      d.lastBlocked = k;
    }
    return;
  }
  const mod = e.ctrlKey || e.metaKey || e.altKey;
  if (mod) {
    if ((e.ctrlKey || e.metaKey) && k === 'a') {
      if (typing) return;                 // 输入框内交给浏览器全选文本
      e.preventDefault();
      window.dispatchEvent(new CustomEvent('shelf:selectall'));
    } else if ((e.ctrlKey || e.metaKey) && k === 'f') {
      e.preventDefault(); focusSearch();
    } else if ((e.ctrlKey || e.metaKey) && k === 'd') {
      e.preventDefault(); toggleFav();
    } else if ((e.ctrlKey || e.metaKey) && k === 'o') {
      e.preventDefault(); openInSlicer();
    } else if ((e.ctrlKey || e.metaKey) && k === 'z') {
      e.preventDefault(); globalUndo();
    }
    return;
  }

  // 单键：输入框聚焦时忽略（Esc 已在上面处理）
  if (typing) return;
  switch (e.key) {
    case '/': e.preventDefault(); focusSearch(); break;
    case ' ': case 'Spacebar': e.preventDefault(); openPreview(); break;
    case 'Delete':
      e.preventDefault();
      // 回执视图的勾选是回执 id（rcp-…），绝不能传给模型 remove；转给回执自己的删除流程
      if (state.contentMode === 'receipts') {
        window.dispatchEvent(new CustomEvent('shelf:receipts-deleteselected'));
      } else {
        removeTargets();
      }
      break;
    case 'F2': e.preventDefault(); renameActive(); break;
    case 'F5': e.preventDefault(); startScan(false); break;
    default:
      if (/^[1-5]$/.test(e.key)) { e.preventDefault(); rate(Number(e.key)); }
  }
}
function bindGlobalKeys() {
  // 捕获阶段注册：先于 menu/detail 等冒泡监听，保证 Esc 逐层关闭只关一层
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('shelf:undo', () => globalUndo());
}

// ---------- 全局点击空白 ----------
function isBlankClick(t) {
  if (!t || !t.closest) return false;
  // .rc-card 是打印回执卡片，和主页面 .card 一样属于「内容」而非空白，
  // 否则编辑模式下点回执卡片会被当成点空白，立刻退出编辑模式。
  return !t.closest('.card, .rc-card, .bulkbar, #toolbar, #sidebar, .detail, .modal, .context-menu, .overlay, .lightbox, .toast, button, input, select, label, .chip, .badge, .nav-item, a');
}
function bindWindowClicks() {
  document.addEventListener('click', (e) => {
    if (isMenuOpen() && !(e.target && e.target.closest && e.target.closest('#context-menu'))) {
      closeMenu();
    }
    if ((state.selection.size || isEditMode()) && isBlankClick(e.target)) {
      // 在编辑模式里，点空白是"退出编辑"，不只是清空勾选
      if (isEditMode()) exitEditMode();
      else window.dispatchEvent(new CustomEvent('shelf:selectionclear'));
    }
    closeQuickOpen();
    closeQuickPrint();
  });
}
