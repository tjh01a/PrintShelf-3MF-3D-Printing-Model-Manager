'use strict';
/**
 * P0 UI 契约静态测试（纯 Node，无需 Electron / 无需显示）。
 *
 * 目的：把本轮「布局 / 卡片 / 详情 / 批量条 / 状态」的结构契约锁住，
 * 防止后续改 CSS 或模板时悄悄退回旧行为。真正的点击交互由
 * tools/probe-p0-ui.js 在 Electron 里验证。
 *
 * 运行：node tests/ui-p0-static-tests.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const files = {
  index: read('src/renderer/index.html'),
  layout: read('src/renderer/styles/layout.css'),
  components: read('src/renderer/styles/components.css'),
  views: read('src/renderer/styles/views.css'),
  app: read('src/renderer/js/app.js'),
  grid: read('src/renderer/js/views/grid.js'),
  detail: read('src/renderer/js/views/detail.js'),
  monitor: read('src/renderer/js/components/monitorbar.js'),
  settings: read('src/renderer/js/views/settings.js'),
  sliced: read('src/renderer/js/views/sliced.js'),
  sidebar: read('src/renderer/js/views/sidebar.js'),
  toolbar: read('src/renderer/js/views/toolbar.js'),
  slicedCss: read('src/renderer/styles/sliced.css'),
  library: read('src/core/library.js'),
  constants: read('src/core/constants.js'),
  mosaic: read('src/renderer/js/components/size-mosaic.js'),
  motion: read('src/renderer/js/components/motion.js'),
};

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (err) {
    failures.push({ name, error: err });
    console.log('  FAIL ' + name + ' :: ' + err.message);
  }
}
function includes(haystack, needle, label) {
  if (!haystack.includes(needle)) throw new Error('缺少 ' + (label || needle));
}
function notIncludes(haystack, needle, label) {
  if (haystack.includes(needle)) throw new Error('不应存在 ' + (label || needle));
}

console.log('\n[1] 顶部工具栏常驻');
test('耗材 / 轮盘 / 语言 / 主题 / 设置直接显示', () => {
  for (const id of ['btn-filaments', 'btn-roulette', 'btn-language', 'btn-theme', 'btn-settings']) {
    includes(files.index, 'id="' + id + '"', id);
  }
});
test('宽屏不折进“更多”，窄屏才收纳次要动作', () => {
  // 宽屏：五个按钮都直接写在标题栏里（见上一条），更多入口默认 display:none。
  includes(files.layout, '.app-more-wrap { position: relative; flex: 0 0 auto; display: none; }', '更多入口默认隐藏');
  // 窄屏（≤999px）才把耗材 / 轮盘 / 语言 / 主题收进面板，窗口按钮永远留在可视区内。
  includes(files.layout, '#btn-filaments,', '窄屏收纳耗材');
  includes(files.layout, '.app-more-wrap { display: block; }', '窄屏显示更多入口');
  // 面板里的每个条目都必须转发到一个真实存在的按钮，不能自己实现一套逻辑。
  for (const id of ['btn-filaments', 'btn-roulette', 'btn-language', 'btn-theme']) {
    includes(files.index, 'data-more-for="' + id + '"', '更多条目 ' + id);
    includes(files.index, 'id="' + id + '"', '原按钮 ' + id);
  }
});

console.log('\n[2] 主区密度与详情宽度');
test('工具栏压缩为 7px 上下内边距', () => {
  includes(files.layout, 'padding: 7px 20px;');
});
test('详情宽度使用 340–380 clamp', () => {
  includes(files.layout, 'width: clamp(340px, 26vw, 380px);');
});
test('统计条压缩成轻量胶囊', () => {
  includes(files.components, '.stat.is-active');
  includes(files.components, 'min-height: 28px;');
});
test('旧统计批量区不再显示', () => {
  includes(files.components, '.stats-actions { display: none !important; }');
});
test('监控条默认折叠且保留展开入口', () => {
  includes(files.monitor, 'let collapsed = true;');
  includes(files.monitor, "btn.dataset.monAct = 'collapse';");
  includes(files.components, '.monitor-bar.is-collapsed .mon-list { display: none; }');
  includes(files.monitor, 'bar.hidden = false;');
  includes(files.monitor, 'applyCollapsed(bar);');
});

console.log('\n[3] 卡片状态 / 动作 / 键盘');
test('状态徽标 hover 不再隐藏', () => {
  notIncludes(files.components, '.card:hover .card-badges, .card:focus-within .card-badges { opacity: 0;', '旧 hover 隐藏规则');
});
test('复选常驻 45% 可见度', () => {
  includes(files.components, 'opacity: .45;');
});
test('卡片动作保留打开 / 来源 / 定位 / 删除 / 更多', () => {
  // 动作条现在由 quickHtml() 产出：网格模式悬停/聚焦时按需插入（省掉每卡 5 个隐藏按钮），
  // 列表模式随卡片一起输出。五个动作一个都不能少。
  const start = files.grid.indexOf('function quickHtml(m)');
  const end = files.grid.indexOf('/** 卡片 DOM 指纹');
  const cardHtml = files.grid.slice(start, end);
  for (const act of ['open', 'source', 'reveal', 'trash', 'more']) {
    includes(cardHtml, 'data-act="' + act + '"', act);
  }
  includes(files.grid, 'function ensureQuickBar(card)', '按需插入动作条');
  includes(files.grid, "state.view === 'list' ? quickHtml(m) : ''", '列表模式常显动作条');
});
test('卡片有 2 行标题与拖拽态', () => {
  includes(files.components, '-webkit-line-clamp: 2;');
  includes(files.components, '.card.is-dragging');
});
test('Enter / Space 有卡片级键盘契约', () => {
  includes(files.grid, 'function onKeyDown(e)');
  includes(files.grid, "e.key === 'Enter'");
  includes(files.grid, "e.key === ' '");
  includes(files.grid, "content.addEventListener('keydown', onKeyDown);");
});
test('耗材色板不遮挡底部动作条', () => {
  const start = files.components.indexOf('.card-colors {');
  const end = files.components.indexOf('.card-colors:focus-visible');
  const block = start >= 0 && end > start ? files.components.slice(start, end) : '';
  includes(block, 'bottom: calc(48px + 8px);', '色板让开 48px 动作条');
});

console.log('\n[4] 详情摘要前置');
test('摘要位于大图之前', () => {
  const summary = files.detail.indexOf('detail-summary');
  const preview = files.detail.indexOf("'<div class=\"detail-preview\">'");
  if (summary < 0 || preview < 0 || summary > preview) throw new Error('detail-summary 不在 detail-preview 之前');
});
test('摘要 sticky 且有主操作', () => {
  includes(files.views, '.detail-summary {');
  includes(files.views, 'position: sticky;');
  includes(files.detail, 'detail-summary-actions');
});
test('更多菜单接管定位 / 复制 / 收藏 / 预览', () => {
  const more = files.detail.slice(files.detail.indexOf('function openMoreMenu'));
  for (const label of ['大图预览', '在资源管理器中显示', '复制路径', '体检 / 优化…']) {
    includes(more, label, label);
  }
});

console.log('\n[5] 批量条唯一化');
test('编辑模式隐藏普通批量条', () => {
  includes(files.components, 'body.edit-mode #bulkbar { display: none !important; }');
});
test('批量条包含删除 / 标签入口', () => {
  includes(files.index, 'id="bulk-tag"');
  includes(files.index, 'id="bulk-delete"');
});

console.log('\n[6] 空 / 骨架 / 错误 / Toast');
test('空态有标题 / 描述 / 添加目录入口', () => {
  includes(files.index, 'id="empty-state"');
  includes(files.index, 'id="empty-title"');
  includes(files.index, 'id="empty-add"');
  includes(files.components, '.empty-state');
});
test('骨架与错误态样式存在', () => {
  includes(files.components, '#content.skeleton-grid');
  includes(files.components, '#content.content-error');
  includes(files.components, '.content-error-card');
});
test('骨架渲染函数可被探针调用', () => {
  includes(files.grid, 'export function showSkeleton(count)');
  includes(files.grid, '__printshelfShowSkeleton');
});
test('错误态有重试按钮绑定', () => {
  includes(files.app, 'function renderContentError()');
  includes(files.app, 'data-content-retry');
  includes(files.app, 'bindContentError()');
});
test('Toast 移到底部并避让批量条', () => {
  includes(files.components, 'bottom: 42px;');
  includes(files.components, 'body:has(#bulkbar:not([hidden])) .toast-container { bottom: 104px; }');
});

console.log('\n[7] 统计可点击筛选');
test('统计按钮带 data-stat-filter 和 aria-pressed', () => {
  includes(files.app, 'data-stat-filter="');
  includes(files.app, 'aria-pressed="');
});
test('点击统计会清掉会挡住结果的条件', () => {
  includes(files.app, 'function applyStatFilter(key)');
  includes(files.app, 'printStatuses: [],');
  includes(files.app, 'state.query.printStatuses');
});

console.log('\n[8] 设置页更新入口与表单对齐');
test('更新软件按钮在设置导航底部，不塞进关于页', () => {
  includes(files.settings, 'settings-nav-footer', '导航底部容器');
  includes(files.settings, 'data-update-action="1"', '更新按钮');
  const about = files.settings.slice(files.settings.indexOf('function renderAbout()'), files.settings.indexOf('function renderClassify()') > 0 ? files.settings.indexOf('function renderClassify()') : undefined);
  notIncludes(about, 'renderUpdateSection()', '关于页不再渲染更新卡');
});
test('切片软件条目纵向排列，参数行不再被挤成竖排', () => {
  includes(files.components, '.settings-content .slicer-row {', '切片条目样式');
  includes(files.components, 'flex-direction: column;', '切片条目纵向');
  includes(files.components, '.settings-content .slicer-args-row', '启动参数行');
  includes(files.components, '.form-row > .switch { flex: 0 0 auto; }', '开关不被固定宽度挤压');
});
test('更新弹窗复用检查/下载/安装事件', () => {
  includes(files.settings, 'function openUpdateDialog()', '更新弹窗');
  includes(files.settings, "data-role=\"update-dialog-body\"", '弹窗容器');
  includes(files.settings, "btn('update-check'", '检查事件');
});

console.log('\n[9] 切片模型模块');
test('侧栏模型库分组有切片模型入口', () => {
  includes(files.sidebar, "{ key: 'sliced'", '侧栏切片入口');
  includes(files.sidebar, "icon: 'i-slice'", '切片图标');
  includes(files.index, 'id="i-slice"', '图标 symbol');
});
test('切片卡片复用模型卡片骨架与独立缩略图协议', () => {
  includes(files.sliced, 'class="card sliced-card', '卡片骨架');
  includes(files.sliced, 'shelf://sliced/', '切片缩略图协议');
  includes(files.sliced, 'data-sliced-act="remove"', '移除索引动作');
  includes(files.sliced, '不会删除磁盘上的切片文件', '只删索引提示');
  includes(files.slicedCss, '.sliced-colors', '切片色板样式');
});
test('切片模式不走模型查询，标题数量独立', () => {
  includes(files.app, "smart === 'sliced'", '切片模式路由');
  includes(files.app, 'api.slicedList(', '切片独立查询');
  includes(files.toolbar, "state.contentMode === 'sliced'", '工具栏切片模式');
  includes(files.toolbar, 'sliced: tr(', '切片标题');
  includes(files.app, 'state.slicedTotal', '切片独立计数');
});
test('网格委托在切片模式短路，避免按模型 id 开详情', () => {
  includes(files.grid, "if (state.contentMode === 'sliced') return;", '网格切片短路');
});
test('切片卡片等高并显示切片软件 logo', () => {
  includes(files.slicedCss, '#content.sliced-grid', '切片网格单列等高');
  includes(files.slicedCss, 'min-height: 2.8em', '标题预留两行');
  includes(files.slicedCss, '.slicer-badge', '切片软件标识样式');
  includes(files.sliced, 'slicerBadgeHtml', '卡片切片软件标识');
  includes(files.sliced, 'assets/slicers/bambu-studio.png', 'Bambu Studio 官方图标');
  includes(files.sliced, 'assets/slicers/orcaslicer.png', 'OrcaSlicer 官方图标');
});
test('列表视图每行等宽', () => {
  includes(files.components, 'align-self: stretch;         /* 列表每行都占满可用宽度', '列表行占满宽度');
  includes(files.components, 'max-width: 100%;', '列表行等宽');
});

console.log('\n[10] 侧栏互斥导航与数值筛选复位');
test('切换主视图会清掉上一视图的筛选', () => {
  includes(files.sidebar, 'withoutBrowseFilters', '统一清理函数');
  includes(files.sidebar, 'BROWSE_FILTER_KEYS', '筛选键清单');
  includes(files.sidebar, "const next = withoutBrowseFilters({ ...state.query, smart: key })", '切换视图清理');
});
test('分类选中时不再同时点亮全部模型', () => {
  includes(files.sidebar, 'const hasNavFilter', '导航互斥判断');
  includes(files.sidebar, 'q.smart === v.key && !hasNavFilter', '激活态互斥');
  includes(files.sidebar, "smart: 'all' }, ['keyword', 'categoryId']", '分类退出其它视图');
});
test('0 / null 不再被当成有效数值筛选', () => {
  includes(files.library, 'const positiveNumber', '正数筛选归一化');
  includes(files.library, 'if (sizeMax != null', 'sizeMax 空值判断');
  includes(files.library, 'if (printedFrom != null', '打印日期空值判断');
});

console.log('\n[11] 卡片大小拼贴（Beta）与飞入动画');
test('拼贴默认关闭：不动现有 UI', () => {
  includes(files.constants, 'sizeMosaic: false', '主开关默认关');
  includes(files.constants, 'sizeMosaicFly: true', '飞入子开关默认开');
});
test('拼贴样式全部挂在 html[data-mosaic="on"] 下，关掉时一条都不命中', () => {
  const css = files.components.replace(/\/\*[\s\S]*?\*\//g, '');
  const bad = [];
  const re = /([^{}]*)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    if (!m[1].includes('data-mosaic')) continue;
    for (const sel of m[1].split(',')) {
      if (!sel.includes('data-mosaic')) continue;
      if (!sel.trim().startsWith('html[data-mosaic="on"]')) bad.push(sel.trim());
    }
  }
  if (bad.length) throw new Error('这些选择器没挂在 html[data-mosaic="on"] 下：' + bad.join(' | '));
});
test('设置页有主开关 + 飞入开关，状态写在 <html data-mosaic>', () => {
  includes(files.settings, 'data-bind="ui.sizeMosaic"', '主开关绑定');
  includes(files.settings, 'data-bind="ui.sizeMosaicFly"', '飞入开关绑定');
  includes(files.settings, 'document.documentElement.dataset.mosaic', '状态写 html');
  notIncludes(files.settings, "content.classList.add('mosaic", '不能往 #content 加 class（会被 applyViewClass 覆盖）');
});
test('飞入开关独立于拼贴主开关（46）：主开关关掉也照播', () => {
  includes(files.mosaic, 'export function flyEnabled', '独立开关函数');
  includes(files.grid, 'opts.enterFromOtherView && flyEnabled(state)', '进入飞入只看飞入开关');
  includes(files.grid, 'added.length && flyEnabled(state)', '滚动追加飞入只看飞入开关');
  includes(files.sliced, 'opts.enterFromOtherView && flyEnabled(state)', '切片飞入只看飞入开关');
  notIncludes(files.grid, 'activeMosaic && mosaicFlyEnabled', '不能再被拼贴主开关卡住');
  notIncludes(files.settings, 'data-bind="ui.sizeMosaicFly" data-kind="bool" disabled', '飞入开关不能被置灰');
});
test('分档模块只导出纯函数，关闭时恒为 null', () => {
  for (const fn of ['computeMosaic', 'mosaicEnabled', 'mosaicFlyEnabled']) {
    includes(files.mosaic, 'export function ' + fn, fn);
  }
  includes(files.grid, 'function refreshMosaic', '分档表刷新入口');
  includes(files.grid, 'const sizeAttrs = ms ?', '档位属性只在有分档表时才写');
});
test('档位进卡片指纹：换筛选导致形状变化时必须重画', () => {
  includes(files.grid, 'ms ? ms.tier + ms.shape : \'\'', 'cardSig 含档位');
});
test('飞入只在「切到模型库入口」+ 拼贴开着时播，且能被打断', () => {
  includes(files.app, 'enterFromOtherView', 'app.js 传入切回标记');
  includes(files.grid, 'opts.enterFromOtherView && flyEnabled(state)', '触发条件');
  includes(files.grid, 'flyIn(qsa(\'.card\', content)', '调用飞入');
  includes(files.grid, 'cancelFlyIn()', '渲染前收掉上一组动画');
  includes(files.motion, 'export function flyIn', '飞入实现');
  includes(files.motion, 'export function cancelFlyIn', '取消实现');
  includes(files.components, '#content[data-flying="1"] { overflow: hidden; }', '动画期间锁滚动容器');
});
test('飞入档位降级：reduced 只淡入，off 一个动画都不建', () => {
  includes(files.motion, "if (!list.length || level === 'off') return handle;", 'off 档不播');
  includes(files.motion, "if (level === 'reduced')", 'reduced 档走淡入');
});
test('回到模型库时把滚动位置还回去', () => {
  includes(files.grid, 'function restoreScrollTop', '滚动位置恢复');
  includes(files.grid, 'returnScrollTop', '缓存被丢弃时也还回去');
});

console.log('\n[12] 44 · 缩略图占满图框 / 四个入口飞入 / 滚动追加飞入');
test('缩略图默认铺满图框：没有四周留白，也没有透明棋盘格', () => {
  notIncludes(files.components, 'var(--checker)', '棋盘格背景必须删掉');
  notIncludes(files.components, '.card-media::before', '棋盘格伪元素必须删掉');
  includes(files.components, 'padding: 0;                  /* 44 · 去掉四周留白', '图片贴边');
  includes(files.components, 'object-fit: cover;', '默认铺满');
  includes(files.components, '.card-img[data-fit="contain"] { object-fit: contain; }', '比例差太多时完整显示');
  // 列表模式的 48px 小方块必须保持完整显示（不能跟着网格的 cover 走）
  const listRule = files.components.match(/\.content-list \.card-img \{([\s\S]*?)\}/);
  if (!listRule || !/object-fit:\s*contain/.test(listRule[1])) {
    throw new Error('列表模式缩略图必须保持 object-fit: contain');
  }
});
test('按「图片比例 vs 图框比例」自适应：加载完、换视图、改窗口都要重判', () => {
  includes(files.grid, 'function applyImgFit', '判定函数');
  includes(files.grid, 'function refitThumbs', '批量重判');
  includes(files.grid, "content.addEventListener('load', onImgLoad, true)", '图片加载完重判');
  includes(files.grid, 'refitThumbs(content)', '渲染 / 切网格列表时重判');
  includes(files.grid, 'refitThumbs();', '窗口缩放时重判');
});
test('侧栏「模型库」四个入口都有飞入（全部模型 / 收藏 / 最近打开 / 切片模型）', () => {
  includes(files.app, "const LIBRARY_SMART_VIEWS = new Set(['all', 'favorites', 'recentOpened', 'sliced'])", '四个入口');
  includes(files.app, 'isLibraryView(mode, smart) && lastRenderedMode !== null', '切到这四个入口之一才播');
  includes(files.app, 'renderSliced({ enterFromOtherView })', '切片视图也传切回标记');
  includes(files.sliced, 'export function renderSliced(opts = {})', '切片渲染收参数');
  includes(files.sliced, 'flyIn(Array.from(content.querySelectorAll(\'.card\'))', '切片卡片飞入');
});
test('切片视图不参与拼贴排版（没有 data-tier，不能被行高/媒体区规则改坏）', () => {
  includes(files.components, '#content.content-grid:not(.sliced-grid)', '拼贴网格规则排除切片');
  includes(files.components, '.card[data-tier] .card-media', '媒体区规则只作用于拼贴卡片');
});
test('滚动追加的批次也飞入，且不锁滚动、不被滚动打断', () => {
  includes(files.motion, 'export function flyInBatch', '追加批次专用入口');
  includes(files.motion, 'const appendHandles = new Set()', '追加句柄独立管理');
  includes(files.motion, 'function cancelEnterFlyIn', '进入动画与追加动画互不干扰');
  includes(files.grid, "const added = qsa('.card', frag)", '追加前先抓出这批卡片');
  includes(files.grid, 'flyInBatch(added, { container: content })', '追加后播飞入');
  includes(files.grid, 'refitThumbs(added)', '追加批次也要重判缩略图');
});

const total = passed + failures.length;
console.log('\nUI P0 static: ' + passed + '/' + total + ' passed');
if (failures.length) {
  console.log('\n失败项：');
  for (const f of failures) console.log('- ' + f.name + ': ' + f.error.message);
  process.exitCode = 1;
} else {
  console.log('全部静态契约通过。');
}
