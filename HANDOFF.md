# PrintShelf 项目交接文档

> 给接手的 AI / 开发者：读完这一份就能继续干活，不用再翻聊天记录。
> 写于 2026-12-10，项目根目录 `D:\AI工具workbuddy\PrintShelf`。

## 0. 一分钟了解

- **是什么**：Windows 桌面应用（Electron + Node），把本机散落的 `.3mf` 模型扫成一个可搜索、可预览、能直接送进切片软件的本地模型库。附带切片模型库、打印回执/成本账本、耗材库存、局域网 3D 打印机设备中心、模型体检/转换、软件内更新。
- **仓库**：`https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager.git`，分支 `main`。本地比远端多两条提交：功能提交 `64f55c2` + 一条 docs 提交（`git log -2` 可看，**尚未推送**；远端停在 `362c7e8`）。
- **版本**：`package.json` = 1.3.0（已发布）。最近做的「卡片大小拼贴 + 飞入动画 + 缩略图占满 + 全局飞入」**尚未发版**，要发就是 1.4.0。
- **用户**：产品作者本人，中文沟通，偏好「直接做完交付、不要反复问」。用户级 `AGENTS.md` 里有他的工作规则（中文、执行优先、风险操作先确认、每轮给交接摘要）——**先读它**。

## 1. 技术栈与目录

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 主进程 | `electron/main.js`、`electron/services.js`、`electron/preload.js` | 窗口、IPC、截图/自检通道（`--capture` / `--smoke` / `--ui-script`） |
| 核心层 | `src/core/*.js`（51 个模块） | **CommonJS**。扫描、解析、缩略图、去重、隔离区、回执、耗材、设备协议、更新器等 |
| 渲染层 | `src/renderer/js/**` | **ESM**。`app.js`（刷新调度）、`state.js`（单一状态 + 订阅）、`api.js`（`window.shelf` 薄封装）、`views/*`（各视图）、`components/*`（动效、菜单、监控条、拼贴分档等） |
| 样式 | `src/renderer/styles/*.css` | `base / layout / components / views / motion / sliced / devices / device-hub / filaments / onboarding / meshopt` |
| 文案 | `src/renderer/locales/{zh-CN,en-US}.js` | 渲染层用 `tr()`；`node tools/i18n-missing.js` 查缺词条 |
| 测试 | `tests/*.js` | 纯 Node 单测（`npm test`）+ UI 静态契约（`tests/ui-p0-static-tests.js`）+ 大库性能（`tests/ui-p0-large-library.js`） |
| 走查探针 | `tools/probe-*.js`（85 个） | 在 Electron 里跑真实 DOM，验证交互 |
| 文档 | `docs/NN-标题.md`（已到 45 号）、截图 `docs/screenshots/NN-描述.png` | 编号递增；新功能写「计划书 → 实现说明」。注意 `docs/44-打印农场工作台…计划书.md` 是**别人写的、未入库**的大计划书（F1–F4），别当成已实现 |

**数据目录**：`src/core/paths.js` 决定。默认 `<项目根>/data`（**已 gitignore，是用户真实数据，322 项 / 531 张缩略图，别碰**）；测试用环境变量 `PRINTSHELF_DATA_DIR` 覆盖。里面是 `library.json`、`settings.json`、`thumbs/`、`backups/`、`logs/`、`filaments.json`、`receipts.json`、切片库等。

## 2. 运行 / 验证 / 打包

```bash
npm install
npm start                      # 启动（launch.js 会清掉 ELECTRON_RUN_AS_NODE）
npm run selftest               # 全量自检：语法 + 30 多个测试套件 + IPC 契约 + 拼贴分档
npm run test:ui                # UI 静态契约（50 条）+ 大库性能（7 条）
node tools/syntax-check.js     # 全仓语法检查（当前 258 文件 0 错）
node tests/size-mosaic-tests.js
npm run setup:rebuild          # 打包安装版 / 便携版（**不要自动执行，要用户点头**）
```

## 3. 架构要点

- **状态**：`state.js` 单一对象 + 订阅；跨模块刷新走 `window` 上的 `shelf:refresh` 事件（`detail.reason`）。
- **刷新调度**：`app.js` 的 `doRefresh(reason)`。`reason` 决定走重路径还是轻路径：
  - `UI_ONLY_REASONS = {viewmode, settings, theme, sidebar, cardSize, selection}` → 只 `applyViewClass()`，不重画卡片；
  - `VIEW_TRANSITION_REASONS = {viewmode, view, smartview}`；`COST_DRIVEN_REASONS = {costs, stock:changed, filaments:changed}`。
  - `mode` 取值：`normal` / `sliced` / `receipts` / `duplicates` / `missing` / `variants` / `broken`。
- **IPC 契约**：`preload.js` 的 `METHODS`、`renderer/api.js` 的 `METHODS`、主进程 handlers 三处必须一一对应，`tools/check-ipc-contract.js` 守着（挂在 selftest 末尾）。加接口时三处一起改。
- **卡片**：`views/grid.js` 的 `cardHtml()` 生成 DOM，`cardSig()` 生成指纹做增量 diff（`reuse` / `patch` / `full` 三种模式，诊断字段在 `window.__printshelfRender`）。大库分批：`PAGE_SIZE = 120`，滚动追加 `appendMore()`。
- **缩略图铺满**（45）：`.card-img` 默认 `object-fit: cover`、无留白、无棋盘格；`grid.js` 的 `applyImgFit()/refitThumbs()` 按「图片比例 vs 图框比例」打 `data-fit="cover|contain"`（0.55–1.8 之间铺满，之外完整显示；占位图固定 contain；列表模式不处理）。重判时机：渲染完、切网格/列表、窗口缩放、追加批次、图片 `load`。
- **飞入**：`motion.js` 两条路径——`flyIn()`（进入视图：锁滚动容器、用户一滚就取消）与 `flyInBatch()`（滚动追加：不锁容器、不被滚动取消、距离短错峰长）。句柄分开：`flyHandle` + `appendHandles`，`cancelFlyIn()` 全收。触发：切到「模型库」四个入口之一（`app.js` 的 `LIBRARY_SMART_VIEWS` / `isLibraryView`），切片视图走 `renderSliced({ enterFromOtherView })`。**46 起开关独立于拼贴**：`size-mosaic.js` 的 `flyEnabled(state)` 只看 `ui.sizeMosaicFly !== false`（默认开），设置页独立成「卡片飞入动画」一节。
- **动效**：`components/motion.js`，档位 `full / reduced / off`（设置 + 系统偏好）。除 `flyIn` 外所有动效 ≤220ms；视图转场用 `withViewTransition(update, {skipVT})`。
- **设置项**：`src/core/constants.js` 的 `DEFAULT_SETTINGS`（`ui.*` 一大堆），设置页 `views/settings.js`（`data-bind="ui.xxx"` + `applyUI(key, value)` 分支）。

## 4. 必须知道的坑（踩过，别再踩）

1. **渲染层不能 import 核心层**：`package.json` 是 `commonjs`，渲染层是 ESM。需要的常量在渲染层内联成「冻结值」副本（见 `grid.js` 顶部 `PRINT_STATUS`）。
2. **不要往 `#content` 加状态 class**：`applyViewClass()` / `renderGrid()` / `showSkeleton()` 会整体覆盖它的 `className`。开关状态写 `<html data-xxx>`（拼贴就是这么做的：`html[data-mosaic="on"]`）。
3. **空状态可见时 `#content` 是 `display:none`**（`#content:empty`、`#main:has(#empty-state:not([hidden])) #content`）。后果：读布局全是 0、`scrollTop` 赋值被浏览器丢掉、`fillToScrollable()` 条件恒成立会把整库一次画完。已分别用 `restoreScrollTop()`（微任务 + rAF 补一次）、`clientHeight === 0` 早退、`flyIn` 的 `layoutReady()` 兜住——**改这块时别把兜底删了**。
4. **`appendMore()` 只能在模型库模式跑**：切片视图也用 `content-grid` 类名，所以里面还有一层 `state.contentMode !== 'normal'` 的早退。
5. **改卡片字段必须同步改 `cardSig()`**：指纹里没有的字段变了不会重画卡片（历史上漏过色板、分类色、来源链接、拼贴档位）。
6. **动效不许叠加**：调用方自己做动画时给 `withViewTransition` 传 `skipVT`。
7. **切片视图不能直接用 `mosaicEnabled()`**：它要求 `contentMode === 'normal'`，切片视图恒为 false。切片自己的飞入用 `flyEnabled(state)`（46 起与拼贴无关）。
8. **拼贴 CSS 必须排除切片视图**：切片也用 `content-grid` 类名，但没有 `data-tier`。网格规则写 `#content.content-grid:not(.sliced-grid)`，媒体区规则写 `.card[data-tier] .card-media`。
9. **`appendMore()` 里要在 `appendChild` 之前把新卡片抓出来**（`qsa('.card', frag)`），append 之后 fragment 就空了。
10. **「用户说没看到动效」先查两件事**：① 是不是在跑已安装的 1.3.0（`C:\Program Files\3MF模型管理器`）——新改动只在源码里，必须 `npm start`；② 滚动追加飞入需要当前视图超过 120 个模型（`PAGE_SIZE`），库太小就没有追加批次。
10. **提交风格**：`feat(ui): …` / `fix: …` / `docs: …` / `chore(release): …`。**不要提交**根目录里那几个未跟踪的旧文件（`FEATURE_BRAINSTORM.md`、`ONBOARDING_CHANGES.diff`、`P0_UI_REVIEW.png`、`ROUND3_CHANGES.diff`）和 `docs/44-打印农场工作台…计划书.md`，都不是本轮产出。
11. **不要自动打包发 Release**，计划书里写明了，发不发由用户决定。**推送远端也要先问**（用户规则：发送/发布先确认）。

## 5. UI 走查工作流（改界面必用）

不要自动化操作用户的真实桌面，也不要碰真实 `data/`。标准做法：

```powershell
$env:PRINTSHELF_DATA_DIR="$env:TEMP\ps-boot-probe-data"   # 隔离数据目录（188 个模型）
Remove-Item "$env:TEMP\ps-boot-probe-data\.capture-userdata" -Recurse -Force -ErrorAction SilentlyContinue
node launch.js --capture="C:\Users\10104\AppData\Local\Temp\uiwalk\xxx.png" `
  --ui-script=tools/probe-xxx.js --no-seed --width=1440 --height=900
```

要点：

- `--ui-script` **必须**配 `--capture`；脚本在页面里执行（外层被包成 async 函数，可用顶层 `await` 和 `return`），返回值打印为 `PRINTSHELF_UI_SCRIPT`，`ok:false` 会让进程失败。
- 隔离目录的 `settings.json` 直接改字段切换状态（PowerShell 里老 JSON 没新键时用 `Add-Member -Force`）。`thumbs/` 空了会全部回退占位图，从真实 `data\thumbs` 拷一份过去。
- **合成键盘事件无效**；`.click()` 和 `dispatchEvent(new Event('input'|'change',{bubbles:true}))` 有效。
- **侧栏点击会整块重渲染导航**，探针里缓存的节点立刻失效，必须重新 `querySelector`。
- capture 是单实例锁：上一个 capture 进程没退干净会报 `PRINTSHELF_CAPTURE_LOCKED`。`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*launch.js*' }` 找到后 `Stop-Process` 再重试（**只杀带 `launch.js --capture` 的，别杀用户自己的 PrintShelf**）。
- 截图后用 Read 工具看图确认，别只看日志。

## 6. 当前状态

**最近完成（已提交推送）**

| 提交 | 内容 |
| --- | --- |
| 本次提交（`git log -1`，未推送） | **飞入动画独立于拼贴开关（46）**：新增 `flyEnabled()`，设置页独立成「卡片飞入动画」一节、默认开、不再置灰；切片视图改用同一开关；探针只数卡片动画。 |
| `64f55c2`（未推送） | **缩略图占满图框 + 模型库四入口飞入 + 滚动追加飞入**。① `.card-img` 默认 cover、去掉留白与棋盘格，`applyImgFit/refitThumbs` 自适应；② 全部模型 / 收藏 / 最近打开 / 切片模型切换都播飞入；③ `flyInBatch` 让滚动追加的每批卡片飞入（不锁滚动、不被滚动打断）。文档 `docs/45`，截图 `docs/screenshots/65–67`，探针 `probe-thumb-fill` / `probe-library-fly` / `probe-scroll-fly(-shot)` / `probe-sliced-fly-shot`。 |
| `362c7e8` | 项目交接文档 `HANDOFF.md` |
| `b0af68c` | **卡片大小拼贴（Beta）+ 切回模型库飞入动画**。设置→外观两个开关，默认关。分档纯函数 `components/size-mosaic.js`（20 条单测）；`motion.js` 的 `flyIn`/`cancelFlyIn`；顺带修了「空视图切回丢滚动位置 / 未布局时把整库画完 / 切片视图可能追加模型卡片」三个既有问题。文档 `docs/42`（计划书）、`docs/43`（实现说明），截图 `docs/screenshots/61–64`。 |
| `1c0a275` | 卡片底色 CSS 兜底值与默认 60 对齐 |
| `2d665e0` | 卡片底色可调（设置→外观 0–100），默认加深。文档 `docs/41` |
| `f84a2e7` | 1.3.0 发布（`docs/40`） |

**验证基线（接手后请保持）**：语法 0 错；`npm run selftest` 全绿（32 套）；`npm run test:ui` 静态契约 51/51 + 大库 7/7；拼贴分档单测 21/0。

## 7. 待办 / 未决

- **推送**：本地比远端多两条功能提交 + 一条 docs 提交，等用户点头再 `git push`。
- **发版**：拼贴 + 飞入 + 缩略图占满都未打包未发 Release（建议 1.4.0），等用户发话。**用户要看到动效必须先从源码 `npm start`，或同意后重新打包**。
- **`cover` 裁切阈值**：`applyImgFit` 的 `0.55–1.8`（最多裁四成）是折中，嫌裁多了可调窄。
- **拼贴「嵌套」的定义**：目前是「大小卡片互相咬合」；用户若要「大卡内嵌小缩略图」需另做（计划书 §8 待拍板）。
- **拼贴预留字段**：`ui.sizeMosaicMetric`（按体积 / 盘数 / 重量分档）只留字段，界面没做。
- **首次打开拼贴的说明弹窗**：本期不做。
- `docs/44-打印农场工作台…计划书.md`（F1–F4：农场工作台 / G-code 一键打印 / STL 识别 / Motion 2.0）是未入库的大计划书，尚未开工，要不要做、什么时候做由用户定。
- 之前遗留的未跟踪文件（见 §4.10）要不要清理，问用户。
- 用户曾问「扫描完成：失败 1」——原因是扫描目录 `C:\Users\10104\Downloads` 不存在，已答复，无需再处理。

## 8. 协作约定（用户偏好）

- 中文、直接、结果导向；能做完就直接做完交付，不要只给方案或教程。
- 涉及删除 / 覆盖 / 发送 / 发布 / 打包等不可逆操作，**先确认**。

## 9. Q 弹物理动效美学规范（全项目长期标准）

本项目的所有交互与过渡动效统一遵循 **「简约、灵动、Q 弹、零闪烁、零模糊」** 五大原则：

1. **Q 弹物理质感（Spring & Squash-Stretch）**
   - 卡片增删、补位、开关滑块、悬浮菜单与侧栏响应均带柔和的物理弹性（如删除卡片时：被删卡蓄力轻弹后向右上方甩飞淡出，右侧与下方邻卡通过 FLIP 依次撞击过来补位，到位瞬间伴随轻微挤压 `scale3d(0.955, 1.032, 1)` 与 Q 弹回弹）。
   - 物理惯性滚轮默认开启（`attachSmoothScroll`），告别 Windows 离散滚轮的僵硬跳动；双向飞入严格绑定「卡片飞入动画」开关（`ui.sizeMosaicFly`），所有动效统一受 `html[data-motion-effective]` 档位控制（`off` 档零开销彻底静音）。
2. **零闪烁增量更新（FLIP + 尾补丁）**
   - 删除模型默认直接移入系统回收站（免确认弹窗，回收站可还原），采用乐观移除 `optimisticRemoveCards` + `animateCardsRemove` FLIP 补位，配合 `renderGrid` 的原地补丁 / 末尾补卡路径，杜绝删一张卡整墙重建闪屏。
3. **Chromium 防模糊与防抖动铁律**
   - **禁止对 16px 小 SVG 图标与文字行做悬停 `scale()` / `rotate()` 合成层提升**（会触发 Chromium 位图拉伸与 ClearType 次像素抗锯齿短暂丢失导致“先糊再清”）；侧栏/菜单悬停位移用矢量友好的 `padding-left` 弹性过渡，按钮/胶囊用弹性阴影反馈。
   - 滚动容器 `#content` 必须保持 `overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; overflow-anchor: none;`，防止飞入动画撑出底部横向滚动条引发整页重排抖动。
   - 进场飞入 `flyIn` 与滚动观察器 `observeScrollFly` 共用 `scrollFlyAnimating` 互斥集合，避免卡片飞到半空被重复武装二次抽搐。
- 事实不确定先核实；不编造、不隐瞒失败。
- 复杂任务给简短计划再执行；每轮结束给交接摘要（本轮结论 / 已确认事实 / 待确认项 / 下一轮建议）。
- 用户接受「做得比现状更明显」的默认值，但**新功能默认必须关闭、不影响现有 UI**。
