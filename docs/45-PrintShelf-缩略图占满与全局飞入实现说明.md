# 45 · 缩略图占满图框 + 模型库四入口飞入 + 滚动追加飞入（实现说明）

> 承接 `docs/42`（计划书）/ `docs/43`（实现说明）的「卡片大小拼贴（Beta）+ 飞入动画」。
> 本篇是作者追加的三条优化的落地记录。全部在隔离数据目录里走查通过，`npm run selftest` / `npm run test:ui` 全绿。

## 0. 三条诉求 → 结论

| # | 诉求 | 结论 |
| --- | --- | --- |
| ① | 3MF 缩略图占满整个图框，图片后面不要透明棋盘格，按卡片大小自适应 | 已做。默认 `object-fit: cover` 铺满、去掉四周 8px 留白、删掉棋盘格伪元素；图片自身比例和图框差太多（细长/超宽）或没有缩略图时自动退回 `contain`，不把模型切掉 |
| ② | 侧栏「模型库」组四个入口（全部模型 / 收藏 / 最近打开 / 切片模型）都要有飞入 | 已做。四个入口互相切换、或从任何其它视图切进来都播 |
| ③ | 鼠标下滑时源源不断的卡片飞入，且是全局动效而不是只在打开界面时 | 已做。滚动追加的每一批新卡片都飞入；不锁滚动容器、不会被用户自己的滚动打断 |

飞入受「设置 → 外观 → 卡片飞入动画」开关控制（**默认开**，46 起独立于拼贴主开关）。
缩略图占满（①）是全局生效的，不受任何开关控制——这是作者明确要的效果。

## 1. ① 缩略图占满图框

### 改了什么

`src/renderer/styles/components.css`

- 删掉 `.card-media::before`（透明棋盘格）和 `.content-list .card-media::before` 这条已失效的规则。
- `.card-img`：`padding: 8px` → `padding: 0`；`object-fit: contain` → `cover`；补 `background: var(--media-2)`，
  透明渲染图 / 加载前不再露出棋盘格。
- 新增 `.card-img[data-fit="contain"] { object-fit: contain; }`。
- 列表模式 `.content-list .card-img` 显式写回 `object-fit: contain`（48px 小方块保持完整显示，不跟着网格走）。
- 拼贴块里原来的 `html[data-mosaic="on"] .card[data-tier="xl"] .card-img { padding: 14px }` 删除（大卡不再额外留白）。

`src/renderer/js/views/grid.js`

- 新增 `applyImgFit(img)`：拿 `naturalWidth/naturalHeight` 和媒体框 `clientWidth/clientHeight` 比，
  `ratio = (nw/nh) / (bw/bh)`；`0.55 < ratio < 1.8` → `cover`，否则 `contain`（最多裁掉约四成，再极端就完整显示）。
  没有缩略图（`data-fallback="1"`，占位图）固定 `contain`；列表模式不处理。
- 新增 `refitThumbs(scope)`：批量重判。传根节点就扫整棵子树，传一批卡片（追加批次）就只扫这批。
- 新增 `onImgLoad`：`content` 上补挂捕获阶段的 `load` 监听（和已有的 `error` 一样，懒加载填 `src` 后会触发）。
- 重判时机：`renderGrid()` 末尾、`applyViewClass()`（网格/列表切换）、`onResizeFill()`（窗口缩放）、
  `appendMore()`（追加批次）、图片 `load` 事件。

### 走查结果（隔离目录 188 模型，拼贴开）

`tools/probe-thumb-fill.js`：

```
imgs 120 | ::before none | object-fit cover | padding 0px
fillOk 30 / 已加载 30 | cover 25 | contain 5 | bad []
```

截图：`docs/screenshots/65-缩略图占满图框.png`。

## 2. ② 模型库四个入口都飞入

### 改了什么

`src/renderer/js/app.js`

- 新增 `LIBRARY_SMART_VIEWS = new Set(['all','favorites','recentOpened','sliced'])` 和 `isLibraryView(mode, smart)`。
- `enterFromOtherView` 从「回到 `smart === 'all'`」放宽成
  「切到这四个入口之一，且 `(mode, smart)` 和上一次渲染的不同」。
- 两处 `renderSliced()` 调用改成 `renderSliced({ enterFromOtherView })`。

`src/renderer/js/views/grid.js`

- 触发条件从 `opts.enterFromOtherView && (reused || !patch)` 放宽成 `opts.enterFromOtherView`。
  原因：收藏 / 最近打开之间互切走的是指纹 diff（`patch`），但用户看到的仍然是「换了一个界面」，必须播。

`src/renderer/js/views/sliced.js`

- `renderSliced(opts = {})` 收参数，渲染完调 `flyIn(Array.from(content.querySelectorAll('.card')), { container: content })`。
- 开头加 `cancelFlyIn()`：上一批动画（进入动画 / 滚动追加）不能跨视图继续播。
- 新增本地 `flyInEnabled()` 只读设置开关。
  **注意**：`size-mosaic.js` 的 `mosaicEnabled()` 要求 `contentMode === 'normal'`，切片视图恒为 false，不能直接用。

`src/renderer/styles/components.css`

- 拼贴排版规则改成 `#content.content-grid:not(.sliced-grid)`，媒体区规则改成 `.card[data-tier] .card-media`。
  切片视图也用 `content-grid` 类名，但它没有 `data-tier`，不排除的话行高 / 媒体区规则会把切片卡片布局改坏。

### 走查结果

`tools/probe-library-fly.js`：

```
favorites    | anims 9  | flying 1 -> 0 | cards 20
recentOpened | anims 8  | flying 1 -> 0 | cards 16
sliced       | anims 12 | flying 1 -> 0 | cards 14 | cls content-grid sliced-grid
all          | anims 11 | flying 1 -> 0 | cards 120
```

截图：`docs/screenshots/66-切片模型飞入中间态.png`（冻结在 40% 处）。

## 3. ③ 滚动追加「源源不断」飞入

### 为什么不能直接复用 `flyIn`

原来的 `flyIn` 是「进入视图」语义：动画期间把容器锁成 `overflow:hidden`、并监听 `wheel`/`scroll` 立刻取消。
滚动追加正好相反——用户正在滚，锁住就滚不动；滚动本身就是触发它的事件。

### 改了什么

`src/renderer/js/components/motion.js`（42 段重构）

- 抽出 `pickCards(list, container, margin, max)`（批量读布局、挑可视区内的卡片）和
  `buildAnims(picked, box, level, tune)`（按方向建动画），两条路径共用。
- 句柄拆成两组：`flyHandle`（进入视图，同时只允许一组）+ `appendHandles`（追加批次，可多组）。
  `cancelEnterFlyIn()` 只收进入那一组；`cancelFlyIn()` 全收（换视图 / 骨架屏 / 卸载时用）。
- 新增 `export function flyInBatch(cards, { container, maxCards, margin })`：
  不锁容器、不改 padding、不监听滚动取消；`margin` 默认 1200px（追加批次落在视口下方，要提前播上）；
  参数 `APPEND_TUNE = { far: 0.45, dur: 420, durBig: 480, stepMax: 26, spread: 460 }`
  —— 距离短、时长短、错峰更长，看起来像卡片一条条流进来。
- 诊断字段：`diag.flyAppend` / `diag.flyAppendCards`、`window.__printshelfRender.flyAppend` / `flyAppendCards`。

`src/renderer/js/views/grid.js`

- `appendMore()` 在 `content.appendChild(frag)` **之前**用 `const added = qsa('.card', frag)` 抓出这批卡片
  （append 之后 fragment 就空了），追加后 `refitThumbs(added)` + `flyInBatch(added, { container: content })`。

### 走查结果

`tools/probe-scroll-fly.js`：

```
round 0 | anims 15 | flying 0 | overflow auto | flyAppend 1 (14)
        | 动画期间再滚一次仍在播 14 | cards 120 -> 180 | 结束后 animsLeft 0
```

关闭拼贴主开关后复跑：`flyAppend 0`、容器未锁、零飞入（改动不外溢）。
截图：`docs/screenshots/67-滚动追加飞入落定.png`。

## 4. 回归

- `node tools/syntax-check.js`：256 文件 0 错
- `node tests/size-mosaic-tests.js`：20 / 0
- `npm run test:ui`：静态契约 50/50（新增第 12 组 5 条；第 11 组触发条件断言同步更新）+ 大库 7/7
- `npm run selftest`：32 套全绿（含 IPC 契约）

## 5. 新增 / 改动的走查探针

| 文件 | 用途 |
| --- | --- |
| `tools/probe-thumb-fill.js` | 缩略图是否贴满图框、有没有棋盘格、cover/contain 分布 |
| `tools/probe-library-fly.js` | 四个入口逐个点击，确认都播飞入且播完还原 |
| `tools/probe-scroll-fly.js` | 滚动追加批次是否飞入、容器是否被锁、是否被滚动打断 |
| `tools/probe-scroll-fly-shot.js` | 追加飞入冻结在 40% 处截图 |
| `tools/probe-sliced-fly-shot.js` | 切片飞入冻结在 40% 处截图 |

## 6. 46 补充：飞入动画独立于拼贴开关（默认开）

作者实测「哪个界面都没有飞入」，原因有两个：

1. 当时的实现把飞入挂在「卡片大小拼贴（Beta）」主开关下（默认关），而作者的真实
   `data/settings.json` 里根本没有 `sizeMosaic` 这个键 → 恒为关 → 一张卡都不播。
2. 已安装的 `C:\Program Files\3MF模型管理器` 是 1.3.0，**没有这些改动**；必须从源码
   `npm start` 运行（或重新打包）才看得到。

### 改了什么

- `size-mosaic.js` 新增 `flyEnabled(state)`：只看 `ui.sizeMosaicFly !== false`，
  **不再要求拼贴主开关打开**；`mosaicFlyEnabled()` 保留给拼贴内部判断。
- `grid.js`：进入飞入与滚动追加飞入的门槛都换成 `flyEnabled(state)`（去掉 `activeMosaic &&`）。
- `sliced.js`：删掉本地 `flyInEnabled()`，改用 `flyEnabled(state)`。
- `settings.js`：飞入开关从拼贴分节里搬出来，独立成「卡片飞入动画」一节，**不再被置灰**；
  拼贴分节只剩主开关。
- `en-US.js`：补 5 条新词条（`node tools/i18n-missing.js` 已确认无缺失）。
- 探针 `probe-library-fly.js` / `probe-scroll-fly.js` 改成只数**卡片上的动画**
  （`cardAnims()`），不再把侧栏高亮之类的无关过渡算进去。

### 走查结果

| 场景 | 结果 |
| --- | --- |
| 拼贴关 + 飞入开 | 四个入口各 12 个卡片动画；滚动追加 17 个动画、容器未锁、滚动不打断 |
| 拼贴开 + 飞入关 | 四个入口 0 动画、`flyAppend 0` |
| 拼贴开 + 飞入开 | 与 45 一致（全部正常） |

回归：静态契约 51/51（新增「飞入开关独立于拼贴主开关」一条）、分档单测 21/0（新增 `flyEnabled` 6 条）、
`npm run selftest` 32 套全绿。

### 仍然生效的降级

- 设置 →「界面动效」= 关闭：一律不播（`motion.js` 档位兜底）。
- 「界面动效」= 精简：只做 180ms 淡入，不位移。

## 7. 未决

- `cover` 会裁掉图片边缘：阈值 `0.55–1.8` 是「最多裁四成」的折中，若觉得裁多了可调窄。
- 透明渲染图在 `cover` 下会按图框裁切；极端长宽比已自动退回 `contain`。
- 滚动追加飞入需要当前视图超过 120 个模型才会触发（`PAGE_SIZE = 120`）；库很小时一屏画完，没有追加批次。
