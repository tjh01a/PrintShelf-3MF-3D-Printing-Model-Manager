# 42 · 卡片大小拼贴（Size Mosaic）与飞入动画 —— 实施计划书（Beta）

> 版本：v1 草稿（2026-12-10）
> 目标读者：负责写代码的模型 / 工程师
> 状态：**仅计划，未动任何代码**
> 硬约束：**默认关闭、不影响现有功能与 UI、可随时一键回退到今天的样子**

---

## 0. 一句话需求

在「设置 → 外观」里加一个 Beta 开关。打开后：

1. 模型库网格里的卡片**不再等大**：3MF 文件越大，卡片越大（宽、高都会变），大卡小卡互相**咬合嵌套**成一整面墙（参考用户手绘稿：竖长条、超宽条、小方块、中等块混排）。
2. 从别的界面（切片模型 / 重复文件 / 回执 / 详情 / 设备中心等）**切回「全部模型」**时，这一墙大小不一的卡片**从四面八方丝滑飞入**，最后落成拼贴好的样子。

关闭开关时，界面与今天**完全一致**（等大网格、无飞入）。

---

## 1. 现状盘点（写代码前必须知道的事实）

以下均已核对过真实代码，不是猜测。

### 1.1 渲染链路

| 位置 | 事实 |
| --- | --- |
| `src/renderer/js/views/grid.js` `renderGrid()` | 网格唯一渲染入口。写 `--card-w`（来自 `state.cardSize`），按 `visibleItems()` 取前 `renderedCount` 条生成 `cardHtml`，优先走「指纹 diff 局部替换」，否则整块 `replaceChildren` |
| `grid.js` `cardHtml(m)` | 卡片 DOM 模板：`article.card > .card-media + .card-info`。**这是 DOM 契约**，`tests/ui-p0-static-tests.js` 与多个 `tools/probe-*.js` 依赖它，不要改结构 |
| `grid.js` `cardSig(m)` | 卡片指纹。**任何会改变卡片外观的新字段都必须进指纹**，否则局部刷新时卡片不会重画 |
| `grid.js` `applyViewClass()` | 直接 `content.className = cls` **整体覆盖**。所以**不要**往 `#content` 上加新 class（会被抹掉），见 §3.1 |
| `grid.js` `appendMore()` / `PAGE_SIZE=120` | 大库分批：首屏 120 张，滚到接近底部再追加一批 |
| `grid.js` `fillToScrollable()` | 内容不足一屏时自动补批 |
| `grid.js` `detachedCache` | 切到特殊视图时把卡片摘进 fragment，回来时条数不变就原样挂回（复用 DOM 与已解码图片） |
| `grid.js` `ensureThumbIO()` / `observeThumbs()` | 缩略图 `IntersectionObserver`，root 是 `#content`，`rootMargin: 600px 0px` |
| `src/renderer/js/app.js` `doRefresh(reason)` | 计算 `state.contentMode`（`normal` / `sliced` / `receipts` / `duplicates` / `variants` / `missing` / `broken`），记 `prevMode`，然后 `renderGrid()` 或特殊视图 |
| `app.js` `VIEW_TRANSITION_REASONS` | `{'viewmode','view','smartview'}`；轻量刷新走 `withViewTransition(doLightRefresh, {maxCards:150})` |
| `app.js` `doLightRefresh` 末尾 | 对 `#content` 做一次 `enterView(..., {distance:6})` 淡入 |
| `src/renderer/js/views/sidebar.js` | 点侧栏主视图 → `setState({query:{smart:key}})` → `emitRefresh('smart')`；点分类 → `emitRefresh('category')`；点保存视图 → `emitRefresh('view')` |
| `src/renderer/js/components/motion.js` | 动效唯一入口。**契约**：只动 `transform`/`opacity`；单次 ≤220ms；`full`/`reduced`/`off` 三档；`off` 档完全不调用 `element.animate()`；**不注册全局 `MutationObserver`/`ResizeObserver`**；View Transitions 回调内禁止 await/IPC |
| `src/renderer/js/views/settings.js` `renderAppearance()` | 外观页所有控件都在这里；`data-bind="ui.xxx" data-kind="bool|number|string"`，`change` 走 `saveBind` → `api.settingsUpdate`；`input` 走 `onInput` 做即时预览；`applyUI(key,value)` 做即时生效 |
| `src/core/constants.js` `DEFAULT_SETTINGS.ui` | 新设置项加在这里（渲染层**不能** import constants，只能内联常量值，见 grid.js 顶部注释） |
| `src/renderer/locales/en-US.js` | 中→英词条表；新增中文文案要在这里补英文 |

### 1.2 现有网格样式（`src/renderer/styles/components.css`）

```css
#content.content-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--card-w), 1fr));
  grid-auto-rows: max-content;
  align-items: stretch;
  align-content: start;
  gap: 16px;
  padding: 20px 24px 40px;
}
#content.content-grid > .card {
  content-visibility: auto;
  contain-intrinsic-size: auto 320px;
  align-self: stretch;
}
.card-media { aspect-ratio: 1 / .72; min-height: 96px; flex: 0 0 auto; }
.card-img   { position: absolute; inset: 0; width: 100%; height: 100%; }
.card-info  { padding: 9px 12px 11px; }
.content-grid .card-info { flex: 1 1 auto; }
.content-grid .card-meta { margin-top: auto; }
```

要点：

- 卡片高度目前由 `.card-media` 的 `aspect-ratio` + `.card-info` 内容撑出来，`grid-auto-rows: max-content`。
- 卡片带 `content-visibility: auto` 与 `contain-intrinsic-size: auto 320px`——**拼贴模式下必须按档位改写或关掉**，否则跨行卡片的高度预估会错，滚动条会跳。
- 卡片 hover 有 `transform: translateY(-2px)`；`.card.selected` 用 `--card-bg`；`.card.is-dragging` 半透明。

### 1.3 卡片上已有的信息（可在大卡上多露一点）

`m.size`（字节，`cardHtml` 已用）、`m.title`/`fileName`、`m.thumbnail`、`m.printStatus`、`m.duplicateGroup`、`m.categoryId`、`m.favorite`、`m.createdAt`、`m.meta.plateCount`（分盘数）、`m.meta.filamentColors`（色板）、`state.costs[m.id]`（价格/重量）。

---

## 2. 设计决策（已定，不要重新发明）

### 2.1 名字与开关

| 设置项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ui.sizeMosaic` | bool | `false` | 主开关：按文件大小自动排布卡片（Beta） |
| `ui.sizeMosaicFly` | bool | `true` | 子开关：切回全部模型时播放飞入动画（主开关关闭时置灰） |
| `ui.sizeMosaicMetric` | string | `'size'` | **预留，本期不实现**：`'size'`（文件大小）/ `'plates'`（分盘数）。代码里留读取口，但只实现 `size` |

**默认必须是 `false`。** 用户升级后界面不变，只有自己去设置里打开才变。

### 2.2 开关状态写到 `<html>`，不写到 `#content`

`applyViewClass()` / `renderGrid()` / `showSkeleton()` 都会整体改写 `#content.className`，往容器上加 class 会被无声抹掉。

所以统一写到根元素（与 `data-theme` / `data-motion` 同一套）：

```
document.documentElement.dataset.mosaic = 'on' | 'off';
document.documentElement.style.setProperty('--mosaic-row', '<px>');
```

所有新 CSS 一律以 `html[data-mosaic="on"]` 为前缀。开关关闭时**一条新规则都不会命中**，这是「不影响现有 UI」的最强保证。

### 2.3 生效范围（白名单）

只在同时满足以下条件时启用拼贴：

- `ui.sizeMosaic === true`
- `state.view === 'grid'`（列表视图永远等大，不动）
- `state.contentMode === 'normal'`（模型库；**切片模型 / 回执 / 重复 / 变体 / 失效 / 损坏一律不启用**）
- 可见条数 ≥ 8（见 §2.5 兜底）

### 2.4 分档算法（核心，纯函数，必须可单测）

新增 `src/renderer/js/components/size-mosaic.js`（渲染层，ESM，无 DOM 依赖的纯函数部分单独导出）：

```js
/**
 * @param {Array<{id:string,size:number}>} items  当前可见 items（已按用户排序）
 * @param {{cols:number}} opts                    当前容器能排的列数（仅用于上限保护，可传 0）
 * @returns {Map<string,{tier:'s'|'m'|'l'|'xl', col:number, row:number}>}
 */
export function computeMosaic(items, opts)
export function tierOf(size, dist)          // 单条判定
export function mosaicEnabled(state)        // 白名单判定
```

**分档用「对数 + 分位数」，不要用固定阈值。** 固定阈值在「全库都是 1–3MB」或「全库 1MB–2GB」两种真实场景下都会退化成清一色。

步骤：

1. 取 `sizes = items.map(m => Number(m.size) > 0 ? Number(m.size) : 0)`，把 0（未知大小）单独归为最小档。
2. 对 `size > 0` 的部分求 `L = Math.log10(size)`，排序后取分位点 `P50 / P80 / P95`。
3. 分档：

| 档 | 条件 | 跨列 × 跨行 | 观感 |
| --- | --- | --- | --- |
| `s` | `size` 未知，或 `L < P50` | 1 × 2 | 小方块（接近现在的卡片） |
| `m` | `P50 ≤ L < P80` | 2 × 2 或 1 × 3 | 中块：宽块 / 竖条 |
| `l` | `P80 ≤ L < P95` | 2 × 3 | 大块 |
| `xl` | `L ≥ P95` | 3 × 4 | 巨块（Hero） |

4. `m` 档宽/竖怎么选：**用 id 的稳定哈希**（例如 `hash(id) % 2`），不要用 `Math.random()`，也不要按下标奇偶——否则换一次排序同一张卡就变形状，用户会以为出 bug。
5. 配额上限（防止一张巨卡吃掉整屏）：
   - `xl` 最多 6 张；`l` 最多占可见条数的 30%。
   - 超额的按 `size` 从大到小**降一档**（xl→l→m→s），规则确定性、可复现。
6. 兜底（返回「全 1×2」，等价于关闭拼贴）：
   - 可见条数 < 8；
   - `max(size) / min(size) < 1.5`（全库大小几乎一样，拼贴没有意义）；
   - 任何异常（数组为空、`size` 全为 NaN 等）。
7. **结果必须确定**：同样的 items 集合（顺序无关）必须得到同样的档位；同一张卡在两次渲染之间不能变档（除非它的大小或集合分布真的变了）。

### 2.5 网格排布：CSS Grid dense，不写 JS 布局引擎

```css
html[data-mosaic="on"] #content.content-grid {
  grid-auto-rows: var(--mosaic-row, 110px);
  grid-auto-flow: row dense;     /* 关键：让小卡去填大卡留下的空洞，形成「嵌套咬合」 */
  align-items: stretch;
}
html[data-mosaic="on"] #content.content-grid > .card {
  content-visibility: visible;   /* 关掉自动跳过：跨行卡的高度预估会错 */
  contain-intrinsic-size: auto none;
  align-self: stretch;
}
html[data-mosaic="on"] .card[data-tier="s"]  { grid-column: span 1; grid-row: span 2; }
html[data-mosaic="on"] .card[data-tier="m"][data-shape="wide"]  { grid-column: span 2; grid-row: span 2; }
html[data-mosaic="on"] .card[data-tier="m"][data-shape="tall"]  { grid-column: span 1; grid-row: span 3; }
html[data-mosaic="on"] .card[data-tier="l"]  { grid-column: span 2; grid-row: span 3; }
html[data-mosaic="on"] .card[data-tier="xl"] { grid-column: span 3; grid-row: span 4; }
/* 卡片高度由行 span 决定，媒体区改为吃满剩余高度 */
html[data-mosaic="on"] .card-media { aspect-ratio: auto; flex: 1 1 auto; min-height: 96px; }
html[data-mosaic="on"] .card-info  { flex: 0 0 auto; }
```

- `--mosaic-row` 由 JS 写：`Math.round(cardSize * 0.5)`（`cardSize` 来自 `state.cardSize` / `--card-w`）。这样「卡片尺寸」滑杆在拼贴模式下依然有效：改滑杆 → 单元列宽和行高一起变。
- 列宽仍用现有 `repeat(auto-fill, minmax(var(--card-w), 1fr))`，**不改**。
- 窄屏（列数 < 3）保护：`xl` 的 `span 3` 会溢出，加媒体查询降到 `span 2`：

```css
@media (max-width: 900px) {
  html[data-mosaic="on"] .card[data-tier="xl"] { grid-column: span 2; grid-row: span 3; }
}
```

**为什么不用绝对定位 / 自研瀑布流**：现有 `appendMore` 分批、`detachedCache` 复用、指纹 diff、`IntersectionObserver` 懒加载、Shift 范围多选、拖拽归类全都建立在「DOM 顺序 = items 顺序、容器是普通流」上。dense grid 只加 CSS，零风险。

**已知取舍（必须在设置页 hint 里写清）**：`dense` 会让视觉顺序与数据顺序不完全一致 → **Shift 范围多选按数据顺序选**，屏幕上可能不是连续的一块。要么接受，要么在 §7 留一个「严格顺序（不填洞）」子开关（本期不做）。

### 2.6 大卡多露信息（纯 CSS，不改 DOM 结构）

DOM 契约不能变，所以**信息全部写在 `.card-info` 里、用 class 控制显隐**，不在 `cardHtml` 里按档位拼不同结构（那会破坏 `cardSig` 与探针）。

- `cardHtml` 追加两个属性：`data-tier="s|m|l|xl"`、`data-shape="wide|tall|square"`（无档位时不写属性）。
- `cardSig` 追加 `tier` 与 `shape`（**必须**，否则换排序后局部刷新不会重画形状）。
- 大卡（`l`/`xl`）通过 CSS 显示额外信息行：分盘数、颜色数、备注首行（若 `.card-info` 里已有对应节点就只做显隐；没有就新增一个 `.card-extra` 节点，**所有档位都输出**，小档位 `display:none`）。

```css
html[data-mosaic="on"] .card-extra { display: none; }
html[data-mosaic="on"] .card[data-tier="l"] .card-extra,
html[data-mosaic="on"] .card[data-tier="xl"] .card-extra { display: flex; }
html[data-mosaic="on"] .card[data-tier="xl"] .card-title { -webkit-line-clamp: 3; font-size: 15px; }
```

### 2.7 飞入动画

**触发条件**（同时满足）：

- `ui.sizeMosaic === true` 且 `ui.sizeMosaicFly !== false`
- 本次是「进入模型库网格」：上一次 `state.contentMode !== 'normal'`，**或**上一次的 `state.query.smart` 不是当前值且当前是 `all`（即从别的侧栏视图切到「全部模型」）
- 不是启动首屏（`app.js` 明确规定 init 首屏不做动效）
- 不是 `detachedCache` 复用路径（DOM 没重建，播了会闪）
- 不是 `appendMore` 追加的批次（滚动追加只做普通淡入或不做动画）

**触发位置**：`app.js` 的 `doRefresh` 已经算好 `prevMode`，把它连同「上一次 smart」一起传给 `renderGrid({ enterFromOtherView: true })`。`renderGrid` 是多处调用的无参函数，**新增可选参数**，不传时行为与今天完全一致。

**动效规格**：

| 项 | 值 |
| --- | --- |
| 每个卡片的起点 | 以**卡片最终位置相对视口中心的方向**为方向（左边来的从左、上面来的从上、角落的从斜角），距离 = `max(视口宽, 视口高) * 0.9`，保证起点在屏幕外 → 视觉上「四面八方飞入」 |
| 关键帧 | `[{ transform: 'translate(dx,dy) scale(.6) rotate(±6deg)', opacity: 0 }, { transform: 'none', opacity: 1 }]` |
| 时长 | 620ms（大卡可到 720ms） |
| 缓动 | `cubic-bezier(.2,.7,.3,1)`（与 `--ease-ui` 同一条，避免和现有过渡分家） |
| 错峰 | 按「离视口中心的距离」或稳定哈希给 0–240ms 的 delay，中心先到、边缘后到 |
| 总时长上限 | ≤ 1000ms（超过就压缩 delay） |
| 参与数量 | 只播**最终位置与视口相交（外扩 200px）**的卡片，且最多 60 张；其余卡片直接就位 |
| 实现 | WAAPI `el.animate(frames, { duration, delay, easing, fill: 'backwards' })`，结束自动还原，**不留残留 class**（与 `motion.js` 的 `enterView` 同一原则） |

**必须处理的三个坑**：

1. **滚动容器溢出**：卡片从屏幕外飞入，`#content` 是 `overflow:auto` 的滚动容器，transform 出的溢出区会让滚动条/滚动高度乱跳。
   做法：动画期间给 `#content` 加 `data-flying="1"`，CSS `overflow: clip`；`finish`/`cancel` 时移除并**还原 `scrollTop`**。监听 `wheel`/`scroll`：用户一滚就立刻 `cancel()` 全部动画并恢复。
2. **和 View Transitions 打架**：`withViewTransition` 会做整页快照。飞入开启时**必须跳过 VT**（走 fallback 直接更新），否则两套动画叠加。`motion.js` 已有 `fallback(why)` 通道，加一个 `opts.skipVT` 即可。
3. **动效契约的例外要写明**：`motion.js` 头注释规定「只动 transform/opacity、单次 ≤220ms」。飞入 620ms 是**显式例外**，只在 `sizeMosaic && sizeMosaicFly && 有效档位 === 'full'` 时发生；并且：

| 有效档位 | 行为 |
| --- | --- |
| `full` | 完整飞入 |
| `reduced` | 降级为纯 opacity 淡入 ≤220ms（复用 `enterView`） |
| `off` | 完全不调用 `element.animate()`，直接就位 |

`prefers-reduced-motion` + `motionFollowSystem` 的现有逻辑原样复用（`motionEnabled()` / `effectiveLevel()`），不要另写一套判断。

**性能**：读 `getBoundingClientRect()` 必须**一次性批量读完再统一写动画**，严禁读写交替（会强制同步布局）。60 张卡 = 60 次读 + 60 个 WAAPI，预算 < 16ms 读 + 动画在合成线程。

**缩略图**：飞入期间首屏卡片的 `<img>` 由现有 `observeThumbs`（`rootMargin 600px`）负责；为了飞入时不空，建议对参与动画的卡片直接 `img.src = data-src` 立即加载（最多 60 张，可接受）。

### 2.8 设置页 UI（`renderAppearance()` 新增一个 `sec`）

放在现有「外观」块内、卡片底色那一行下面：

```
卡片大小拼贴（Beta）
  [开关] 按文件大小自动排布卡片（Beta）
  [开关] 切回全部模型时播放飞入动画        ← 主开关关闭时 disabled + 置灰
  提示：卡片大小按 3MF 文件大小自动分四档，文件越大卡片越大，大卡小卡会互相咬合。
        只作用于模型库的网格视图；列表视图、切片模型、重复 / 变体 / 回执等视图不受影响。
        排序仍按你选的排序方式，Shift 多选按数据顺序（屏幕上可能不相邻）。
        这是 Beta 功能，随时可以关掉回到等大网格。
```

- 开关用现有 `sw(label, checked, 'data-bind="ui.sizeMosaic" data-kind="bool"')`。
- `applyUI(key, value)` 增两个分支：`sizeMosaic` → 写 `dataset.mosaic` + 触发一次 `renderGrid()`（重新分档）；`sizeMosaicFly` → 只记状态，不重绘。
- `onInput` 不需要处理（开关没有拖动预览）。
- 新增中文文案全部补进 `src/renderer/locales/en-US.js`。

### 2.9 常量与默认值

`src/core/constants.js` 的 `DEFAULT_SETTINGS.ui` 追加：

```js
// 42 · 卡片大小拼贴（Beta）：默认关闭；打开后按文件大小分四档排布网格卡片。
sizeMosaic: false,
sizeMosaicFly: true,
sizeMosaicMetric: 'size',   // 预留：'size' | 'plates'，本期只实现 size
```

老设置文件没有这些键时，渲染层按 `undefined → 关闭` 处理，**不需要迁移逻辑**。

---

## 3. 分阶段实施（每阶段可独立提交、可独立回滚）

### 阶段 0 · 开关骨架（行为零变化）

**改**：`constants.js`（3 个默认值）、`settings.js`（外观页开关 + `applyUI` 分支）、`app.js`（init 时写 `dataset.mosaic='off'`）、`en-US.js`。

**验收**：开关能存能读；打开/关闭时界面**没有任何可见变化**；`npm run test:ui` 与 `npm run selftest` 全绿。

---

### 阶段 1 · 分档纯函数 + 单测

**新增**：`src/renderer/js/components/size-mosaic.js`、`tests/size-mosaic-tests.js`（纯 Node，无 Electron），并把新测试加进 `package.json` 的 `selftest` 串里。

**单测必须覆盖**：

1. 空数组 / 1 条 / 7 条 → 兜底（全 `s`）。
2. 全库大小相同（`max/min < 1.5`）→ 兜底。
3. 1000 条对数正态分布 → 四档都有，且 `xl ≤ 6`、`l ≤ 30%`。
4. **确定性**：同一集合打乱顺序两次调用，档位结果一致。
5. `size` 为 0 / `undefined` / `NaN` / 负数 → 归 `s`，不抛错。
6. `m` 档的宽/竖由 id 决定：同一 id 在不同数组里形状一致。
7. 超额降档：构造 100 条全在 P95 以上 → 降档后 `xl` 仍 ≤ 6。

**验收**：`node tests/size-mosaic-tests.js` 全通过；`node tools/syntax-check.js` 0 错。

---

### 阶段 2 · 网格拼贴样式与卡片自适应

**改**：`components.css`（§2.5 / §2.6 的规则，全部带 `html[data-mosaic="on"]` 前缀）、`grid.js`（`cardHtml` 加 `data-tier`/`data-shape`、可选 `.card-extra`；`cardSig` 加 `tier`/`shape`；`renderGrid` / `appendMore` 调 `computeMosaic` 并写档位；写 `--mosaic-row`）、`app.js` / `settings.js`（开关打开时写 `dataset.mosaic='on'` 并重绘）。

**实现要点**：

- `computeMosaic` 结果按 `visibleItems()` 的数组引用做缓存（照 `visibleCache` 的写法），避免每次刷新重算。
- `appendMore` 追加的卡片必须用**同一份分档结果**（按 id 查 Map），不能重新算分布，否则滚动时前面的卡会变档。
- 分档分布变了（换筛选 / 新增模型）时，Map 失效 → 走一次全量重绘（`lastRender` 指纹长度或 tier 不一致时 `canPatch=false` 即可自然落到全量）。
- `showSkeleton()` 保持等大骨架，不启用拼贴。
- 列表视图、切片视图、特殊视图：**不写 `data-tier`**，走原样。

**验收**：

- 关闭开关：截图与改动前逐像素一致（同一数据目录、同一窗口尺寸对比）。
- 打开开关：出现大小不一、互相咬合的拼贴墙；改「卡片尺寸」滑杆仍有效；窗口拉窄到 900px 以下不出现横向溢出。
- 1000 条大库：首屏仍是 120 张，滚动追加正常，滚动条不抖。
- 多选 / 拖拽归类 / 右键菜单 / 悬停动作条 / 色板浮层 / 收藏 / 状态徽标全部照常。

---

### 阶段 3 · 飞入动画

**改**：`motion.js`（`withViewTransition` 加 `opts.skipVT`；新增 `flyIn(cards, opts)` 统一入口，内部判档位）、`grid.js`（`renderGrid(opts)` 触发 + 动画期间 `data-flying` + `cancel` 清理）、`app.js`（`doRefresh` 传 `enterFromOtherView`）、`components.css`（`#content[data-flying="1"] { overflow: clip; }`）。

**新增**：`tools/probe-size-mosaic.js`（走查探针，见 §5）。

**验收**：

- 从「切片模型」→ 全部模型：卡片从四面八方飞入并落成拼贴，全程无滚动条跳动、无闪烁、无残留 transform（动画结束后 hover 上浮正常）。
- 从「重复文件」/「回执」/「设备中心」/ 详情返回：同样播放。
- 在全部模型内部换分类 / 搜索 / 排序：**不播放**（只走现有淡入）。
- 滚动追加的卡片：**不播放**。
- 动效档位 `reduced` → 只有淡入；`off` → 完全无动画。
- 飞入过程中滚动 / 快速连点侧栏 → 动画立即取消，DOM 状态正确，不留 `data-flying`。

---

### 阶段 4 · 验收、文档与发版建议

**改/新增**：

- `tests/ui-p0-static-tests.js` 追加契约（见 §4）。
- `docs/43-PrintShelf-卡片大小拼贴与飞入动画.md`（实现说明 + 截图 + 已知取舍）。
- `docs/screenshots/` 放 4 张图：关闭态、开启态（浅色）、开启态（深色）、飞入中帧。
- 版本号：这是 Beta 新功能，建议 **1.4.0**；是否发版由作者决定，**不要自动打包发 Release**。

**验收**：`npm run selftest`（含新测试）全绿；`npm run test:ui` 全绿；探针截图人工看过。

---

## 4. 必须守住的契约（改动前后都要成立）

写代码时逐条对照，**任何一条不成立都算没做完**：

1. `article.card > .card-media + .card-info` 的 DOM 结构不变（可加属性、可加 `.card-extra` 子节点）。
2. 关闭 `ui.sizeMosaic` 时：CSS 无新规则命中、JS 无新分支生效、截图与改动前一致。
3. `#content.className` 仍只由 `gridCls()` + `content-special`/`sliced-grid` 决定（新状态一律走 `<html data-*>`）。
4. 卡片指纹 `cardSig` 覆盖所有影响外观的新字段（`tier`、`shape`）。
5. `appendMore` / `fillToScrollable` / `detachedCache` / `thumbIO` 行为不变。
6. `window.__printshelfRender` 诊断计数与 `window.__printshelfSetItems` 继续可用（`tests/ui-p0-large-library.js`、`tools/probe-p0-ui.js` 依赖）。
7. 不新增全局 `MutationObserver` / `ResizeObserver`（`motion.js` 契约第 5 条）；窗口尺寸变化靠 CSS Grid 自适应，不靠 JS 测量。
8. 动效：只动 `transform` / `opacity`；`off` 档零 `element.animate()`；飞入是**唯一**的 >220ms 例外，且只在 `full` 档。
9. 不改 `library.json` / `settings.json` 的既有字段语义；不写迁移脚本；不改扫描器与 core 数据层。
10. 1000 条库：查询 < 1000ms、关键词查询 < 500ms（`tests/ui-p0-large-library.js` 现有预算）不得退化；拼贴分档 O(n) 且有缓存。
11. 键盘可达：卡片仍是 `tabindex="0"`，Enter 开详情、Space 勾选；Tab 顺序 = DOM 顺序 = 数据顺序。
12. 列表视图、切片模型、重复 / 变体 / 回执 / 失效 / 损坏视图：完全不受影响。

`tests/ui-p0-static-tests.js` 建议新增的断言（照现有 `includes()` 风格写）：

- `constants.js` 含 `sizeMosaic: false`（默认关闭是硬契约）。
- `components.css` 里每一条含 `data-mosaic="on"` 的规则，**不得**出现在没有该前缀的选择器上（可用正则粗查）。
- `settings.js` 含 `data-bind="ui.sizeMosaic"`。
- `size-mosaic.js` 存在且导出 `computeMosaic` / `tierOf` / `mosaicEnabled`。
- `grid.js` 的 `cardSig` 里出现 `tier`。

---

## 5. 验证方法（不要操作用户的真实桌面）

沿用本项目已有的隔离验证方式：

```powershell
$env:PRINTSHELF_DATA_DIR="$env:TEMP\ps-boot-probe-data"   # 隔离数据目录，不碰真实库
node launch.js --capture=<png> --ui-script=<probe.js> --no-seed --width=1440 --height=900
```

已知事实：

- 合成键盘事件**无效**；元素上的 `.click()` 与 `dispatchEvent(new Event('input'|'change',{bubbles:true}))` **有效**。
- `--ui-script` 必须配 `--capture`。
- 截图前删掉 `$env:TEMP\ps-boot-probe-data\.capture-userdata`。
- 档位/主题可直接改隔离目录里的 `settings.json`（`ui.sizeMosaic`、`ui.theme`）。

`tools/probe-size-mosaic.js` 至少要打印：

- `mosaic` 当前值、`--mosaic-row` 计算值；
- 前 20 张卡的 `data-tier` / `data-shape` 分布统计；
- 每张卡 `getBoundingClientRect()` 的宽高（证明确实大小不一）；
- 飞入是否触发、参与的卡片数、动画总时长；
- 动画结束后 100ms 再取一次 `getComputedStyle(card).transform`（必须是 `none`）。

---

## 6. 风险与回退

| 风险 | 缓解 |
| --- | --- |
| 拼贴让大库首屏变慢 | 分档 O(n) + 缓存；首屏仍 120 张；`content-visibility` 关掉后靠 `contain: layout paint` 兜住 |
| dense 让 Shift 多选看起来不连续 | 设置页 hint 写明；本期不做「严格顺序」开关 |
| 飞入动画在低配机器掉帧 | 只播首屏 ≤60 张；`reduced`/`off` 档降级；用户一滚就取消 |
| transform 溢出把滚动容器搞乱 | 动画期间 `overflow: clip` + 还原 `scrollTop`（§2.7 坑 1） |
| 与 View Transitions 叠加 | 飞入时 `skipVT`（§2.7 坑 2） |
| 换筛选后卡片形状乱跳 | 分档 Map 按 items 引用缓存；分布变则全量重绘；`tier` 进指纹 |
| 出问题要回退 | 关掉开关即可（默认就是关的）；不涉及数据层，无迁移、无残留 |

---

## 7. 本期不做（明确划界，避免模型顺手加戏）

- 不做「严格顺序（不填洞）」子开关。
- 不做按分盘数 / 重量 / 面数分档（`sizeMosaicMetric` 只留字段）。
- 不做拼贴下的虚拟滚动 / 绝对定位瀑布流。
- 不做卡片拖拽手动调整大小、不做卡片内嵌小卡（另一种「嵌套」理解，见 §8）。
- 不改详情页、不改扫描器、不改任何 core 数据结构。
- 不自动打包、不自动发 Release。

---

## 8. 需要作者确认的两点（不确认就按默认假设做）

1. **「嵌套」的理解**：本计划按「大小卡片互相咬合拼贴」（参考手绘稿的混排）实现。如果作者想要的是「大卡片内部再嵌几张小缩略图」的层叠效果，那是另一套 DOM 结构，需要单独一期。
2. **默认档位**：开关默认关闭。是否需要在首次打开时弹一次说明（Onboarding）由作者决定，本期不做。

---

## 9. 顺手可修的小瑕疵（与本功能无关，量力而行）

`applyCardDepth` 的兜底值与默认值 60 不一致：`src/renderer/js/app.js` 里 `Number.isFinite(d) ? … : 35`，`src/renderer/js/views/settings.js` 里 `… : 45`。建议统一成 60。改与不改都不影响本功能。

---

## 10. 交付清单（阶段 4 结束时）

- [ ] `src/renderer/js/components/size-mosaic.js`
- [ ] `tests/size-mosaic-tests.js`（并进 `selftest`）
- [ ] `tools/probe-size-mosaic.js`
- [ ] `src/core/constants.js` / `settings.js` / `app.js` / `grid.js` / `motion.js` / `components.css` / `en-US.js` 的改动
- [ ] `tests/ui-p0-static-tests.js` 新增契约
- [ ] `docs/43-PrintShelf-卡片大小拼贴与飞入动画.md` + `docs/screenshots/` 4 张图
- [ ] 一份执行报告：改了什么、验证结果、已知取舍、是否发版（由作者决定）
