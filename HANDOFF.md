# PrintShelf 项目交接文档

> 给接手的 AI / 开发者：读完这一份就能继续干活，不用再翻聊天记录。
> 写于 2026-12-10，项目根目录 `D:\AI工具workbuddy\PrintShelf`。

## 0. 一分钟了解

- **是什么**：Windows 桌面应用（Electron + Node），把本机散落的 `.3mf` 模型扫成一个可搜索、可预览、能直接送进切片软件的本地模型库。附带切片模型库、打印回执/成本账本、耗材库存、局域网 3D 打印机设备中心、模型体检/转换、软件内更新。
- **仓库**：`https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager.git`，分支 `main`，当前 HEAD = `b0af68c`（与远端一致）。
- **版本**：`package.json` = 1.3.0（已发布）。最近做的「卡片大小拼贴 + 飞入动画」**尚未发版**，要发就是 1.4.0。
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
| 走查探针 | `tools/probe-*.js`（80 个） | 在 Electron 里跑真实 DOM，验证交互 |
| 文档 | `docs/NN-标题.md`（44 篇，已到 43 号）、截图 `docs/screenshots/NN-描述.png` | 编号递增；新功能写「计划书 → 实现说明」 |

**数据目录**：`src/core/paths.js` 决定。默认 `<项目根>/data`（**已 gitignore，是用户真实数据，322 项 / 531 张缩略图，别碰**）；测试用环境变量 `PRINTSHELF_DATA_DIR` 覆盖。里面是 `library.json`、`settings.json`、`thumbs/`、`backups/`、`logs/`、`filaments.json`、`receipts.json`、切片库等。

## 2. 运行 / 验证 / 打包

```bash
npm install
npm start                      # 启动（launch.js 会清掉 ELECTRON_RUN_AS_NODE）
npm run selftest               # 全量自检：语法 + 30 多个测试套件 + IPC 契约 + 拼贴分档
npm run test:ui                # UI 静态契约（45 条）+ 大库性能（7 条）
node tools/syntax-check.js     # 全仓语法检查（当前 253 文件 0 错）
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
- **动效**：`components/motion.js`，档位 `full / reduced / off`（设置 + 系统偏好）。除 `flyIn` 外所有动效 ≤220ms；视图转场用 `withViewTransition(update, {skipVT})`。
- **设置项**：`src/core/constants.js` 的 `DEFAULT_SETTINGS`（`ui.*` 一大堆），设置页 `views/settings.js`（`data-bind="ui.xxx"` + `applyUI(key, value)` 分支）。

## 4. 必须知道的坑（踩过，别再踩）

1. **渲染层不能 import 核心层**：`package.json` 是 `commonjs`，渲染层是 ESM。需要的常量在渲染层内联成「冻结值」副本（见 `grid.js` 顶部 `PRINT_STATUS`）。
2. **不要往 `#content` 加状态 class**：`applyViewClass()` / `renderGrid()` / `showSkeleton()` 会整体覆盖它的 `className`。开关状态写 `<html data-xxx>`（拼贴就是这么做的：`html[data-mosaic="on"]`）。
3. **空状态可见时 `#content` 是 `display:none`**（`#content:empty`、`#main:has(#empty-state:not([hidden])) #content`）。后果：读布局全是 0、`scrollTop` 赋值被浏览器丢掉、`fillToScrollable()` 条件恒成立会把整库一次画完。已分别用 `restoreScrollTop()`（微任务 + rAF 补一次）、`clientHeight === 0` 早退、`flyIn` 的 `layoutReady()` 兜住——**改这块时别把兜底删了**。
4. **`appendMore()` 只能在模型库模式跑**：切片视图也用 `content-grid` 类名，所以里面还有一层 `state.contentMode !== 'normal'` 的早退。
5. **改卡片字段必须同步改 `cardSig()`**：指纹里没有的字段变了不会重画卡片（历史上漏过色板、分类色、来源链接、拼贴档位）。
6. **动效不许叠加**：调用方自己做动画时给 `withViewTransition` 传 `skipVT`。
7. **提交风格**：`feat(ui): …` / `fix: …` / `docs: …` / `chore(release): …`。**不要提交**根目录里那几个未跟踪的旧文件（`FEATURE_BRAINSTORM.md`、`ONBOARDING_CHANGES.diff`、`P0_UI_REVIEW.png`、`ROUND3_CHANGES.diff`），不是本项目产出。
8. **不要自动打包发 Release**，计划书里写明了，发不发由用户决定。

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
| `b0af68c` | **卡片大小拼贴（Beta）+ 切回模型库飞入动画**。设置→外观两个开关，默认关。分档纯函数 `components/size-mosaic.js`（20 条单测）；`motion.js` 的 `flyIn`/`cancelFlyIn`；顺带修了「空视图切回丢滚动位置 / 未布局时把整库画完 / 切片视图可能追加模型卡片」三个既有问题。文档 `docs/42`（计划书）、`docs/43`（实现说明），截图 `docs/screenshots/61–64`。 |
| `1c0a275` | 卡片底色 CSS 兜底值与默认 60 对齐 |
| `2d665e0` | 卡片底色可调（设置→外观 0–100），默认加深。文档 `docs/41` |
| `f84a2e7` | 1.3.0 发布（`docs/40`） |

**验证基线（接手后请保持）**：语法 0 错；`npm run selftest` 全绿；`npm run test:ui` 静态契约 45/45 + 大库 7/7；拼贴分档单测 20/0。

## 7. 待办 / 未决

- **发版**：拼贴 + 飞入未打包未发 Release（建议 1.4.0），等用户发话。
- **拼贴「嵌套」的定义**：目前是「大小卡片互相咬合」；用户若要「大卡内嵌小缩略图」需另做（计划书 §8 待拍板）。
- **拼贴预留字段**：`ui.sizeMosaicMetric`（按体积 / 盘数 / 重量分档）只留字段，界面没做。
- **首次打开拼贴的说明弹窗**：本期不做。
- 之前遗留的未跟踪文件（见 §4.7）要不要清理，问用户。
- 用户曾问「扫描完成：失败 1」——原因是扫描目录 `C:\Users\10104\Downloads` 不存在，已答复，无需再处理。

## 8. 协作约定（用户偏好）

- 中文、直接、结果导向；能做完就直接做完交付，不要只给方案或教程。
- 涉及删除 / 覆盖 / 发送 / 发布 / 打包等不可逆操作，**先确认**。
- 事实不确定先核实；不编造、不隐瞒失败。
- 复杂任务给简短计划再执行；每轮结束给交接摘要（本轮结论 / 已确认事实 / 待确认项 / 下一轮建议）。
- 用户接受「做得比现状更明显」的默认值，但**新功能默认必须关闭、不影响现有 UI**。
