# PrintShelf · UI 走查与三批优化（1.2.8）

日期：2026-12-06
范围：界面视觉 / 性能 / 易用性三方向，一次性做完 A（修缺陷）+ B（视觉）+ C（性能）三批。

## 0. 走查方法

- 隔离数据目录 `PRINTSHELF_DATA_DIR`（约 223 条模型），`node launch.js --capture=… --ui-script=… --no-seed`。
- 每次抓图前从真实数据目录覆盖 `settings.json` 并删除 `.capture-userdata`，避免截图互相污染。
- 全部结论用页面内 JS 探针实测（DOM 几何、计算样式、节点数、渲染耗时），不靠肉眼猜。
- 探针与截图：`tools/probe-p0-ui.js`（12 项契约）、`tests/ui-p0-static-tests.js`（37 项静态契约）、
  `tests/ui-p0-large-library.js`（7 项大库性能）。

## 1. A 批：真实缺陷（全部已修并实测验收）

| 编号 | 问题 | 实测证据 | 修法 |
| --- | --- | --- | --- |
| A1 | 窄屏 720px 下窗口按钮被挤出窗口外点不到；侧栏抽屉默认展开遮住主区 | 标题栏实际宽 785px > 窗口 720px，最大化/关闭按钮落在 706–777px | 标题栏新增「更多」入口（默认 `display:none`，≤999px 才显示并收纳耗材/轮盘/语言/主题），窗口按钮永远留在可视区；`sidebar-state.js` 新增 `initNarrowSidebar()`，进入窄屏自动收起、离开恢复、用户手动切换优先 |
| A2 | 回执/重复/变体/损坏视图仍显示模型库统计条（且格子是可点筛选器，点了无意义） | 回执页统计条可见 | `renderStats()` 在非 `normal`/`sliced` 模式直接隐藏统计条并清空签名，回模型库后恢复 |
| A3 | 统计条被裁切并出现横向滚动条 | 1480 宽下 `scrollW > clientW` | `.stats-cells` 去掉滚动条 + 右侧渐隐 mask（仅溢出时生效），新增 `syncStatsOverflow()`（ResizeObserver + resize + 渲染后）与滚轮横向滚动 |
| A4 | 列表模式「盘数」被截断 | 列表行 meta `truncated` | 盘数拆成独立 `span.card-meta-plates`（`flex:0 0 auto`），列表 `.card-meta` 改弹性宽度 130–210px |
| A5 | 重复文件路径在扩展名前断词 | `.dup-path` 用 `break-all` | 改 `word-break:normal; overflow-wrap:anywhere`，扩展名包 `<span class="path-ext">`（nowrap） |
| A6 | 网格卡片高度不一 | 同行高度 279–305 | 网格 `align-items:stretch`、`.card-info` 占满、`.card-meta` 顶到底；实测同行全部 291 |
| A7 | 「打印回执」命名不统一 | 侧栏/页头/设置三处叫法不同 | 统一为「打印回执」，补 en-US 与 `tools/i18n-overrides-extra.js` 英文 |

验收：`titlebar scrollW=clientW=720`、三个窗口按钮都在窗口内、`sidebarCollapsed=true`、回执页 `statsBarHidden=true`、
1480 宽统计条 `scrollW=clientW=828`、列表行盘数独立可见、同行卡片等高。

## 2. B 批：视觉

- **分类底色**：整卡 8%/14% 混色改为 3%/6% + 左侧 3px 色条（`motion.css` 第 5 节）。实测卡片底色接近纯白、色条 3px。
- **`¥??` 弱化**：只改样式（透明底 + `opacity:.6`），**行为不变** —— docs/14 与 `tools/probe-card-price.js` 把「算不出则 ¥??」当契约。实测 160 unknown / 20 known。
- **监控条折叠态**：`padding:4px 20px` + `background:var(--bg)`，高度 40 → 30px。
- **卡片悬停**：网格 hover / focus-within 时状态徽标整块淡出，避免被底部滑出的动作条半遮；空闲态仍完整可见。
- **设备中心**：`.dh-body` 由 `minmax(240px,.78fr) minmax(420px,1.35fr)` 改为 `minmax(220px,300px) minmax(420px,1fr)`，实测左 300px / 右 886px（原来左栏 545px 大片空白）。

## 3. C 批：性能

1. **卡片快捷动作条按需插入**：网格模式不再为每张卡输出 5 个隐藏按钮，改为 `mouseover` / `focusin` 委托时
   `ensureQuickBar(card)` 注入；列表模式仍随卡片一起输出（`quickHtml(m)`）。
   实测：网格初始 `.card-quick` 数为 0，悬停后 5 个按钮；列表模式 120 个。
2. **色板浮层数据不再内嵌**：`colorsHtml` 去掉 `data-color-tip` JSON 与每卡 `colorShareData()` 预计算，
   `showColorTip(el)` 改为按 `closest('.card').dataset.id` → `findItem()` 现算（保留 `dataset.colorTip` 兜底）。
   实测浮层仍显示「各色占比 + 需打印盘数 4 盘」。
3. **大库分批渲染**：`PAGE_SIZE=120`，首屏只画前 `renderedCount` 张，`appendMore()` 在距底 900px 时追加。
   实测：180 条库初始只画 120 张（节点 7377 → 3235、HTML 508KB → 220KB）；1200 条首屏 120 张 9.3ms，滚动后 240 张。

### 3.1 分批渲染的两个补丁（本轮补做）

- **下限一整页**：`renderedCount = max(min(总数, PAGE_SIZE), min(renderedCount, 总数))`。
  否则「筛成 20 条再切回全部」会只剩 20 张卡，而且内容太短滚不动、追加永远触发不了，看起来像模型丢了。
- **补到可滚动**：`fillToScrollable()` 在渲染后与窗口 resize 时调用，内容比一屏短（没有滚动事件）时主动补批，
  直到出现可滚动余量或全部画完。

实测：搜索到 0 条再清空 → 180 张全部画出（120 + 补 60）；1200 条库滚动 8 轮补齐 1000 张。

## 4. 契约与测试更新

`tests/ui-p0-static-tests.js` 有两条旧断言与本轮改动冲突，已按新契约改写（不是放宽）：

- 原「不再把次要动作折进更多面板」→ 现「宽屏不折进更多、窄屏才收纳」：断言 `.app-more-wrap` 默认 `display:none`、
  窄屏才 `display:block`、面板每个条目 `data-more-for` 都转发到一个真实存在的按钮。
- 原「cardHtml 内必须含 5 个 data-act」→ 现「quickHtml 内必须含 5 个 data-act，且存在 `ensureQuickBar`、
  列表模式常显」。

`tools/probe-p0-ui.js` 同步更新：

- 更多入口：改为断言 1440 宽下更多入口隐藏、5 个顶部按钮可见。
- 卡片：断言空闲态徽标 opacity ≥ 1、网格初始动作条 0 个按钮、悬停/聚焦后 5 个且含删除。
- 大库：首屏 ≤ 200 张、懒加载属性齐全、滚动补齐到 1000 张、渲染耗时 < 3s。
- 骨架：调用前先等在途渲染落定（原来会被异步 `renderGrid` 冲掉，属探针竞态）。

## 5. 回归结果

| 项目 | 结果 |
| --- | --- |
| `node tools/syntax-check.js` | 243 文件 / 0 语法错误 |
| `node tests/run-tests.js` | 68 通过 |
| `npm run selftest` | 32 套件全过 + IPC 契约一致（180 方法 / 26 事件） |
| `npm run test:ui` | 静态 37/37 + 大库 7/7 |
| `tools/probe-p0-ui.js`（Electron 内） | 12/12 `ok:true` |

## 6. 未做 / 留待后续

- 分批渲染没有加「还有 N 个」文字提示（追加在距底 900px 时静默完成，观感上无停顿）。
- `docs/03-接口契约.md` 里 `¥??` 的旧描述未改（本轮只改样式，行为未变）。
- 上一轮「启动预加载与后台回填」与本轮改动一起进入 1.2.8。
