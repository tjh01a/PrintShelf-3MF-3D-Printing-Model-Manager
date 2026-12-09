# 43 · PrintShelf 卡片大小拼贴（Beta）与飞入动画 · 实现说明

> 计划书见 `docs/42-PrintShelf-卡片大小拼贴与飞入动画计划书.md`。本文只写「实际做成了什么、怎么验的、哪些没做」。
> 全部改动已完成并验证；**默认关闭，不影响现有功能和 UI**。

## 一句话结论

设置 → 外观 → **卡片大小拼贴（Beta）** 里多了两个开关。打开主开关后，「全部模型」的卡片会按 3MF 文件大小分成小 / 中 / 大 / 巨四档，大小不一、互相咬合成一面拼贴墙；再打开「切换回来时飞入」，从切片模型 / 打印回执 / 重复文件等界面切回「全部模型」时，卡片会从四面八方飞进各自的位置。关掉主开关，界面与改动前逐像素一致。

![拼贴开启](screenshots/61-拼贴开启.png)
![拼贴关闭](screenshots/62-拼贴关闭.png)

## 怎么用

| 开关 | 默认 | 作用 |
| --- | --- | --- |
| 卡片大小拼贴（Beta） | 关 | 卡片按文件大小分档并咬合排布；大卡多露一行「色数 · 盘数 · 重量」 |
| 切回模型库时卡片飞入 | 开（主开关关时不可点） | 从别的界面切回「全部模型」时播一次飞入动画 |

## 分档规则（`src/renderer/js/components/size-mosaic.js`）

- 按文件大小取**对数**后用分位数切档：P50 / P80 / P95 → 小 / 中 / 大 / 巨。
- 跨度：小 = 1 列 × 2 行；中 = 2×2（宽）或 1×3（竖，由模型 id 的稳定哈希决定，同一张卡每次都是同一个形状）；大 = 2×3；巨 = 3×4。
- 巨档最多 6 张、大档最多占 30%，超额按「体积从大到小」往下调档，保证小卡始终填得满。
- 条数少于 8 张、或最大 / 最小体积差不到 1.5 倍时，整体退回等大网格 —— 少量模型没有「大小不一」的意义。
- 网格用 `grid-auto-flow: row dense`，行高由 CSS 跟着「卡片尺寸」滑杆走（0.5 倍列宽，夹在 60–200px），拖滑杆实时生效，不用 JS 写值。
- 窄屏（≤900px）巨档 / 大档自动降级成 2 列，避免横向溢出。

## 飞入动画（`src/renderer/js/components/motion.js` 的 `flyIn`）

- **只在**「从别的界面切回模型库」时播：首屏、换筛选、换排序、追加下一批、开关设置都不播。
- 方向 = 卡片最终位置相对内容区中心的方向（正好在中心的按序号给角度），距离 = 内容区长边的 0.9 倍，起点在屏幕外；`translate + scale(.6) + rotate(±6°)` 归零，opacity 0 → 1。
- 时长 620ms（大卡 700ms），错峰 delay 合计 ≤240ms，离中心近的先到；用 `fill: backwards`，播完不留任何 transform，不会盖掉卡片悬停上浮。
- 只播最终位置落在可视区（外扩 200px）内的卡片，最多 60 张，其余直接就位。
- 动画期间内容区锁成 `overflow: hidden`（`#content[data-flying="1"]`），并用 `padding-right` 补回滚动条宽度，布局前后完全一致；**用户一滚就立刻收掉**。
- 档位降级：`reduced` 档只做 180ms 纯淡入；`off` 档一个动画都不创建。

![飞入中间态](screenshots/63-飞入动画中间态.png)
![飞入落定](screenshots/64-飞入落定.png)

## 改了哪些文件

| 文件 | 改动 |
| --- | --- |
| `src/core/constants.js` | `ui` 新增 `sizeMosaic:false` / `sizeMosaicFly:true` / `sizeMosaicMetric:'size'`（预留） |
| `src/renderer/js/components/size-mosaic.js` | 新增：分档纯函数（`computeMosaic` / `mosaicEnabled` / `mosaicFlyEnabled` / `mosaicRowHeight`） |
| `src/renderer/js/components/motion.js` | 新增 `flyIn` / `cancelFlyIn`；`withViewTransition` 增加 `skipVT`（两套动画不叠加） |
| `src/renderer/js/views/grid.js` | 分档表 `refreshMosaic()`、卡片写 `data-tier` / `data-shape` / 大卡多露一行信息、档位进卡片指纹、飞入触发与取消、滚动位置还原 |
| `src/renderer/js/views/settings.js` | 外观页新增拼贴开关组；状态只写 `<html data-mosaic>`（不能写 `#content` 的 class，会被 `applyViewClass` 覆盖） |
| `src/renderer/js/app.js` | `applyMosaic()`、开关变更事件、`lastRenderedMode` 判断「是不是从别的界面切回来」 |
| `src/renderer/styles/components.css` | 拼贴样式整块（每条规则都以 `html[data-mosaic="on"]` 为前缀）+ 飞入期间锁滚动容器 |
| `src/renderer/locales/en-US.js` | 8 条英文词条 |
| `tests/size-mosaic-tests.js` | 新增 20 条分档单测（已进 `npm run selftest`） |
| `tests/ui-p0-static-tests.js` | 新增第 11 组 8 条静态契约（默认关、CSS 前缀、触发条件、降级、滚动还原） |
| `tools/probe-size-mosaic.js`、`tools/probe-mosaic-fly*.js` | 走查探针（开关两态、飞入、取消、带滚动位置） |

## 顺带修掉的 3 个既有问题

做飞入时发现这条路径上有三个老毛病，一并修了（都不影响原有语义）：

1. **从空视图切回来会跳回顶部**：空状态还占着位时 `#content` 是 `display:none`，`scrollTop` 赋值会被浏览器直接丢掉。现在失败时会补一次（微任务 + 下一帧），并且即使摘下来的卡片缓存被丢弃也把位置还回去。
2. **回到模型库时会把整库一次性画出来**：`fillToScrollable()` 在 `#content` 还没布局时条件恒成立，会一口气补完所有批次（大库会明显卡）。现在没布局时直接不补。
3. **切片视图里可能追加进模型卡片**：切片视图也用 `content-grid` 这个类名，滚动 / resize 时 `appendMore()` 会把模型卡片塞进去，还会把已渲染计数抬高、导致回来时 DOM 复用失效。现在非模型库模式直接不追加。

## 验证

环境：隔离数据目录 + `--capture` + `--ui-script`（不碰真实桌面与真实数据）。

| 项目 | 结果 |
| --- | --- |
| `node tools/syntax-check.js` | 253 个文件，0 语法错误 |
| `node tests/size-mosaic-tests.js` | 20 通过 / 0 失败 |
| `npm run test:ui` | 静态契约 45/45（含新增第 11 组）；大库 7/7 |
| 拼贴开 / 关两态 | 开：120 张卡 4 档 `{s:63, m:40, l:15, xl:2}`、5 种尺寸、`grid-auto-rows 120px`、`flow dense`；关：120 张卡全部无 `data-tier`、无附加信息节点、`flow row`、卡片等大，与改动前一致 |
| 飞入（切片 → 全部模型） | 触发，飞入 11 张可视卡片；播完 transform 全为 `none`、`data-flying` 清除、`padding-right` 还原、`overflow` 回到 `auto` |
| 飞入中途滚动 | 立刻收掉：动画数归 0、`data-flying` 清除、可见性 / 内边距还原、卡片 opacity 回到 1 |
| 带滚动位置（滚到 900 再切走切回） | 滚动位置原样回到 900，走 DOM 复用（`lastMode: reuse`），飞入的是当前可见那批卡片 |
| 飞入子开关关 / 拼贴主开关关 | 一个动画都不创建，`lastFly` 为空 |
| `reduced` 档 | 只建 11 个 180ms 淡入动画，播完同样无残留 |

## 本期没做 / 待你拍板

- 「嵌套」按**大小卡片互相咬合**实现。如果你要的是「大卡内部再嵌几张小缩略图」，那是另一个功能，需要另做。
- 主开关默认关闭，首次打开没有弹说明（计划书里列为本期不做）。
- `sizeMosaicMetric`（按体积 / 按盘数 / 按重量分档）只留了字段，界面上没做。
- 没有自动打包发版。要发 1.4.0 的话跟我说一声。

## 回退

关掉主开关即可；代码层面 `html[data-mosaic]` 不为 `on` 时拼贴 CSS 一条都不命中、`cardHtml` 不写档位属性、`flyIn` 不会被调用。
