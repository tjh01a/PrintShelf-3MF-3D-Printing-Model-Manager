# 44 · 3D 打印农场工作台、G-code 一键打印、STL 识别与灵动动效（Motion 2.0）—— 综合实施计划书

> 版本：v1 计划稿（2026-12-10）
> 状态：**仅计划与调研，未改动任何代码**
> 适用项目：PrintShelf（当前基线 `main @ 362c7e8`，v1.3.0）
> 硬约束：**不破坏现有 UI 与 DOM 契约、不触碰真实 `data/`、新功能默认安全/可回退、严格保持 `npm run selftest` 与 `npm run test:ui` 全绿**

---

## 0. 需求总览与总体路线

本计划书覆盖四个相互协同的新特性，目标是将 PrintShelf 从「本地 3MF 模型库」进化为**「模型库 + 个人/小型 3D 打印农场生产控制台」**，同时扩展 STL 生态并全面提升交互动效质感：

| 编号 | 特性 | 核心价值 | 依赖关系 |
| --- | --- | --- | --- |
| **F1** | **工作台模式（3D 打印农场批量模式）** | 一键切入工业精密风批量生产台；基于「模板 3MF」按品牌自动路由拓竹/快造切片软件执行无头批量切片；智能队列分配、清床锁、错峰加热、库存预检、机群指挥墙 | 复用 F2 发送引擎、F3 STL 识别、现有 `slicer`/`orcapresets`/`printers`/`filaments`/`monitor` |
| **F2** | **G-code / `.gcode.3mf` 悬停一键发打印机打印** | 切片模型卡片鼠标悬停快捷按钮即弹出在线打印机清单（打印中/空闲/兼容性一目了然），一键上传并开打，支持多盘选盘与快造自动抽 `.gcode` | 增强 `printers.sendJob` / `BambuAdapter` / `Moonraker` |
| **F3** | **原生识别与管理 `.stl` 模型文件** | 扫描、监听、解析 Binary/ASCII STL，纯 Node 软件光栅化生成 3D 预览缩略图，无缝融入图库/搜索/去重/同款变体/送切片/打印农场 | 扩展 `utils` / `scanner` / `watcher` / `scan-worker` / `shapeprint` |
| **F4** | **简约灵动动效系统（Motion 2.0）** | 物理直觉微过冲、侧栏/分段胶囊滑动连续性、卡片微光影与微弹簧反馈、浮层分层进出、打印机运行态呼吸光晕；严守 `full/reduced/off` 三档与零叠加契约 | 扩展 `base.css` / `motion.css` / `motion.js` |

### 推荐分阶段落地顺序

```mermaid
flowchart LR
  P1["阶段 1 · F3<br/>STL 原生识别 + 纯 Node 缩略图"] --> P2["阶段 2 · F2<br/>G-code 悬停一键发送打印"]
  P2 --> P3["阶段 3 · F1<br/>农场工作台 + 模板 3MF 无头切片 + 队列分配"]
  P3 --> P4["阶段 4 · F4<br/>Motion 2.0 全站简约灵动动效"]
```

**为什么这样排期**：
1. **先做 F3（STL）**：让库里同时拥有 `.3mf` 和 `.stl` 一等公民，后面工作台批量切片一步到位兼容双格式，不用返工。
2. **再做 F2（G-code 一键打印）**：把拓竹 FTPS+MQTT 与快造 Moonraker 的真机发单、选盘、防冲突通道打磨扎实，工作台直接复用同一套发单引擎。
3. **再做 F1（农场工作台）**：聚焦无头 CLI 编排、模板 3MF 展开、机群调度和炫酷工作台 UI。
4. **最后做 F4（Motion 2.0）**：在标准模型库与农场工作台都就绪后，统一调校节奏、缓动曲线与降级表现，避免动效返工或与工作台过场打架。

---

## 1. 现状盘点（已核实的代码与环境事实）

写代码前必须基于以下已核实的真实事实，禁止凭空假设：

### 1.1 代码库事实
| 模块 | 位置 | 现状与关键约束 |
| --- | --- | --- |
| 切片软件管理 | `src/core/slicer.js` | 已支持探测并启动 `Bambu Studio`、`Snapmaker Orca`、`OrcaSlicer` 等；但目前仅做 GUI `spawnDetached` 打开文件，**无无头 CLI 切片编排** |
| 预设解析 | `src/core/orcapresets.js` | 已实现快造 Orca / OrcaSlicer 系统+用户预设沿 `inherits` 链完整解析（并处理了 UTF-8 BOM 坑）；**尚未覆盖 Bambu Studio 预设目录** |
| 打印机服务 | `src/core/printers.js` | 已实现 `sendJob(id, filePath, opts)`、`action`、`setTemp`、实时轮询与双通道（拓竹 LAN MQTT / 云端 + 快造 Moonraker） |
| 拓竹发单 | `src/core/adapters/bambu.js` | 已实现隐式 FTPS(990) 上传 `.3mf` + MQTT `project_file` 启动；**现状缺陷**：硬编码 `Metadata/plate_1.gcode`、未算 `md5`、每次 `sendJob` 新建独立 MQTT 连接可能干扰常驻监控连接、尚未支持多盘选择与 AMS 映射 |
| 快造发单 | `src/core/moonraker.js` | 已实现 `/server/files/upload` multipart 流式上传（`root=gcodes`, `print=true`）；**现状缺陷**：未区分 `.gcode` 与 `.gcode.3mf`（给 Klipper/Moonraker 发多盘 `.gcode.3mf` 需自动抽取目标盘 `.gcode`） |
| 切片库与视图 | `src/core/sliced.js`、`sliced3mf.js`、`src/renderer/js/views/sliced.js` | 独立存储 `data/sliced.json`，已解析盘级信息 `plates[]`（含 `gcodeEntry`/`weightG`/`predictionSec`/`printerModelId`）与切片软件标识；卡片 `.card-quick` 目前只有「打开 / 定位 / 移除」，**尚无发送打印机入口** |
| 悬停二层菜单先例 | `src/renderer/js/components/quickopen.js` | 已解决 `.card-media { overflow: hidden }` 裁切下拉框的问题：挂 `body` 的 `fixed` 浮层 `.qpop`，按 `getBoundingClientRect()` 实时定位+自动上翻+防闪烁。**F2 必须复用这套成熟模式** |
| 扫描与监听 | `src/core/utils.js`、`scanner.js`、`watcher.js`、`scan-worker.js` | 均通过 `utils.isModel3mf(p)` 强过滤，仅放行普通 `.3mf`；扫描解析在 `worker_threads` 中执行，主进程负责缩略图落盘与写库 |
| 网格与几何指纹 | `src/core/mesh3mf.js`、`shapeprint.js` | 纯 Node 实现包围盒/体积/边拓扑统计与 D1/D2/D3/D4/A3 形状分布指纹，但读网格目前仅解压 3MF ZIP 的 `.model` XML |
| 动效基座 | `src/renderer/js/components/motion.js`、`styles/motion.css`、`styles/base.css` | 唯一动效入口，三档 `full/reduced/off`，只动 `transform`/`opacity`，不注册全局 `MutationObserver`/`ResizeObserver`；`--ease-ui: cubic-bezier(.2,.7,.3,1)`；拼贴飞入 `flyIn` 为显式例外 |
| 架构红线 | `HANDOFF.md` | 渲染层(ESM)不能 import 核心层(CJS)；新增 IPC 需同步 `preload.js` / `renderer/api.js` / 主进程三处并用 `check-ipc-contract.js` 验收；不要往 `#content` 加状态 class（改挂 `<html data-xxx>`）；改卡片字段必同步 `cardSig()` |

### 1.2 本机已验证环境事实
已只读确认本机已安装三套目标切片软件：
- `C:\Program Files\Bambu Studio\bambu-studio.exe`
- `C:\Program Files\Snapmaker_Orca\snapmaker-orca.exe`
- `C:\Program Files\OrcaSlicer\orca-slicer.exe`

**重要实测观察**：Windows 下 `bambu-studio.exe` 与 `snapmaker-orca.exe` 属于 Windows GUI 子系统程序（`SUBSYSTEM:WINDOWS`），直接执行 `--help` 不会像普通控制台程序那样在 PowerShell 输出完整帮助文本（快造 Orca 会向 stderr 打印 Sentry/trace 日志）。因此无头切片编排**绝不能依赖解析 stdout 进度百分比**，而应以 **进程退出码 + `--outputdir` 产物文件校验 + 日志文件/stderr 采集** 作为权威状态判定！

---

## 2. 功能一（F1）：工作台模式 —— 3D 打印农场批量生产中心

### 2.1 行业调研结论：3D 打印农场真正有用的功能是什么？

调研对比了 SimplyPrint、Bambu Farm Manager、AutoFarm3D（3DQue）、Printago 四款主流农场软件，筛掉依赖云端/电商 SaaS 的重功能，提炼出**最适合 PrintShelf 本地桌面端的 7 项核心能力**：

| 农场能力 | 业界标杆 | PrintShelf 落地形态 | 优先级 |
| --- | --- | --- | --- |
| **1. 模板 3MF 无头批量切片** | Printago 云切片 / Orca CLI | 用户导入调好参数的模板 `.3mf`（按机器分），批量选模型一键无头切片，自动按品牌路由拓竹/快造切片软件 | **P0（本期必做）** |
| **2. 智能生产队列与一键分配** | SimplyPrint AutoPrint / AutoFarm3D | 支持「份数拆单」（1 个模型打 6 份自动拆成 6 子单分摊多机）、按品牌+机型+空闲+清床状态+耗材匹配一键自动分配或拖拽指派 | **P0（本期必做）** |
| **3. 清床安全锁（Bed Clearance Gate）** | AutoFarm3D / Bambu Farm Manager | 打印完成后机器自动锁定为「待清床」，**禁止自动发下一单防撞头**；用户取件后一键点「已清床」才恢复派单 | **P0（本期必做）** |
| **4. 错峰加热启动（Staggered Start）** | SimplyPrint / Bambu Farm Manager | 多机一键开打时，可配置启动间隔（0 / 30 / 60 / 120 秒）或「最大并发升温台数」，防止多热床同时满载跳闸 | **P0（本期必做）** |
| **5. 机群指挥墙 + 批量控制** | Bambu Farm Manager | 一屏看全机群状态/进度/温度/AMS 或 U1 四头槽位/ETA；支持全部暂停、一键重启失败任务转派空闲机、查看实时快照 | **P0（本期必做）** |
| **6. 耗材库存预检与成本联动** | SimplyPrint / PrintShelf 现有账本 | 切片后汇总整批预计耗材克数，开打前对比 `stock.js` 余量预警；完工自动沉淀进 `receipts.json` | **P1（本期衔接）** |
| **7. ETA 排产时间轴 & 生产套装（BOM）** | SimplyPrint Gantt / Printago SKU | 底部可折叠的机群时间轴（每台机当前+队列预计完工时间）；后续可存“套装清单（A×1+B×2）”一键入队 | **P1（时间轴本期 / BOM 二期）** |

### 2.2 炫酷 UI 与模式切换设计（Standard Shelf ⇄ Farm Workbench）

#### 入口与隔离机制
- **切换入口**：标题栏右侧新增胶囊切换按钮 `#btn-workbench`（文案「工作台」/ 图标 `i-cpu` 或 `i-factory`，带极淡的呼吸状态点：当农场有任务在排队或切片时亮起）；支持快捷键 `Ctrl+Shift+F`。
- **零侵入挂载**：
  - 根元素切换 `<html data-workspace="shelf" | "farm">`（默认 `shelf`，首次升级零打扰）。
  - 在 `#app` 下新增独立容器 `#farm-workbench`（`hidden` 态不占布局、不渲染 DOM）；切入时隐藏 `#workspace`（原侧栏+主区），不销毁原网格缓存，切回时原模型库滚动位置、筛选与选中态 100% 保留。
  - 在标准模型库选中多张模型后，底部 `#bulkbar` 新增一个「送入工作台批量生产」按钮，一键携带当前选中的模型切入工作台待产区！

#### 视觉美学（Precision Mission Control · 精密工业控制台）
- **专属工业暗夜主题（默认，右上角可切换「跟随主主题」）**：
  - 画布底色 `#0a0e17`，叠加极微弱 `24px × 24px` 工程点阵背景（`rgba(148,163,184,0.06)`），立刻营造区别于日常图库的「进入控制台」仪式感。
  - 表面层级：浮雕暗板 `#111827` + 1px 极细高光边框 `rgba(255,255,255,0.07)` + 状态语义微光（运行=青蓝 `#38bdf8`、就绪=翡翠 `#10b981`、待清床=琥珀 `#f59e0b`、切片中=靛紫 `#818cf8`、异常=珊瑚红 `#f43f5e`）。
  - 全部进度、温度、ETA、克重数字强制 `font-variant-numeric: tabular-nums` 等宽字体对齐，像精密仪器面板一样稳定不抖动。
- **三栏空间布局（1440×900 最佳，≥1100×800 自动收紧左栏）**：
  1. **左栏（280px）· 资源与模板仓**：
     - Tab 1「模型库」：即时搜索/筛选 `.3mf` & `.stl`，点击 `+` 或拖拽加入中间生产舱；支持按分类快速挑件。
     - Tab 2「切片模板」：管理用户导入的模板 `.3mf`（按拓竹 / 快造分组，展示机型、喷嘴、层高、耗材、默认标记，支持导入/删除/设为某品牌默认）。
  2. **中栏（主视区）· 切片舱 & 生产队列**：
     - **顶部 KPI 仪表条**：在线空闲机数 / 打印中机数 / 队列待打数 / 本批预计总用料与耗材库存预警徽标。
     - **上半区 · 无头批量切片舱（Batch Slicer Dock）**：
       - 待切清单（缩略图 + 名称 + `3MF`/`STL` 标签 + 份数步进器 `×1..99` + 目标品牌/模板下拉）。
       - 轻量覆盖项（折叠默认继承模板）：自动排版（开）、自动朝向（关）、缩放比例（100%）。
       - 主操作按钮：**「一键无头批量切片」** + 取消按钮；切片中每行展示实时阶段（展开模板 → 调用拓竹/快造 CLI → 校验 G-code → 回填缩略图）。
     - **下半区 · 生产队列（Print Queue）**：
       - 状态分栏/筛选：待分配 / 已分配待发 / 打印中 / 已完成 / 失败。
       - 顶部动作栏：**「一键智能分配」**、**「错峰全部开打」**（旁置错峰间隔选择器 `0s / 30s / 60s / 120s`）、清空已完成。
       - 支持把任意队列卡片**直接拖拽到右侧某台打印机卡片上**完成手动指派！
  3. **右栏（360px）· 机群指挥墙（Fleet Wall）**：
     - 按品牌分组（拓竹 / 快造）或按状态排序展示每台机：
       - 头部：名称 + 型号 + 品牌标 + 状态胶囊（空闲就绪 / 待清床 / 打印中 / 离线）。
       - 中部：环形进度或条形进度 + 当前任务名 + 喷嘴/热床/腔体温度 + AMS/U1 槽位色条 + 剩余时间。
       - 底部快捷动作：
         - 打印完成态：高亮琥珀按钮 **「我已清床 · 标记就绪」**；
         - 空闲就绪且有已分配任务：高亮翡翠按钮 **「立即开打」**；
         - 打印中：暂停 / 停止（二次确认）/ 看实时快照；
         - 异常态：一键 **「重新入队转派」**。
     - 底部可折叠 **「ETA 排产时间轴」**，横条直观展示各机台何时完工、下一单预计何时完成。

### 2.3 核心技术方案：基于「模板 3MF」的无头批量切片引擎

#### 新增核心模块（均纯 Node，位于 `src/core/`，零 Electron 依赖）
1. `src/core/farm-templates.js`：模板 `.3mf` 管理与「身份证」解析器（落盘 `data/farm-templates.json`，原模板只读快照拷贝至 `data/farm-templates/<id>.3mf`）。
2. `src/core/bambu-presets.js`（或将 `orcapresets.js` 泛化为 `slicer-presets.js`）：统一支持 **Bambu Studio**（`%APPDATA%/BambuStudio/user/...` + `<Bambu 安装目录>/resources/profiles/BBL`）与 **Snapmaker Orca / OrcaSlicer** 的预设继承链展开。
3. `src/core/farm-slicer.js`：无头 CLI 切片调度器（路由品牌、准备临时配置、执行子进程、解析产物、回填缩略图、清理临时目录）。
4. `src/core/farm-queue.js`：农场队列、清床锁状态、智能分配算法、错峰启动调度器与持久化（落盘 `data/farm-queue.json`，原子写 + 损坏备份，与 `sliced.js` 同级健壮性）。

#### 关键技术细节与已识别的 6 大坑点防线

| 坑点 | 原因（已调研核实） | 本方案防线 |
| --- | --- | --- |
| **坑 1：`--load-settings` 不吃 `project_settings.config` 碎片** | Bambu/Orca CLI 要求 `--load-settings "machine.json;process.json"` 与 `--load-filaments "f1.json;..."` 必须是完整合法的独立 profile JSON，直接传 project 碎片会静默丢参数 | 从模板 3MF 读取 `Metadata/project_settings.config`，结合 `slicer-presets` 按 `inherits` 链补全系统基线，拆分并写出合规的 `machine.json`、`process.json`、`filament_N.json` |
| **坑 2：`different_settings_to_system` 静默重置陷阱** | 3MF/配置里若缺少或清空 `different_settings_to_system`，Orca/Bambu CLI 会静默用系统默认值覆盖用户自定义参数且仍返回退出码 0 | 拆分/合成模板配置时**显式保留并补全**所有与基线不同的键写入 `different_settings_to_system`，并在单测里断言关键覆盖参数（层高、填充、温度、墙数）确实生效 |
| **坑 3：模板 3MF 私有/多盘/支撑参数保真** | 部分对象级设置或自定义床面设置仅存于 3MF 容器的 `model_settings.config` | 提供 **双路径切片模式**：① 标准 CLI 路径（`--load-settings` + `--load-filaments` + `--arrange 1 --slice 0 --export-3mf`）；② 备选「3MF 容器注入模式」（以模板 3MF 为壳替换网格后执行 `--slice 0`），**阶段 3 动工前先跑真机探针验证哪条路径在拓竹/快造最新版本最稳** |
| **坑 4：无头切片产物缩略图空白** | CLI 无头模式缺 OpenGL 上下文，`Metadata/plate_1.png` 常为空白或缺失 | 切片完成后由后处理步骤把源模型的缩略图（3MF 内嵌图或 STL 渲染图）复制到 `data/sliced-thumbs/` 并绑定到产物记录，保证 UI 预览不白屏 |
| **坑 5：Windows GUI 子系统无 stdout 与单实例锁** | 本机实测 `bambu-studio.exe` / `snapmaker-orca.exe` 为 GUI 子系统程序，可能无标准输出且同品牌并发多开可能撞锁或抢占 `%APPDATA%` 锁 | **同品牌串行（`concurrency=1`）、跨品牌并行**（拓竹和快造可同时切！）；调用时 `windowsHide: true` + 独立 `--outputdir` + 明确超时（默认 5 分钟/件，可取消并 `taskkill /T /F` 清理子进程树）；以「退出码 === 0 且产物含非空 `Metadata/plate_*.gcode`」为成功唯一标准 |
| **坑 6：不同品牌机型张冠李戴** | 拓竹和快造的 G-code 头部、启动宏、换料宏完全不兼容 | 强约束路由表：**拓竹打印机 → 只认 `bambu` 模板 + `bambu-studio.exe`**；**快造打印机 → 只认 `snapmaker` 模板 + `snapmaker-orca.exe`**；分配任务时校验 `job.brand === printer.brand`，不匹配禁止自动分配（手动强拖弹红色阻断警告） |

#### 阶段 3 动工前置验证（强制 Go/No-Go 探针）
在写农场 UI 之前，先在临时目录编写并运行 `tools/probe-cli-slice.js`，用本机真实的 `bambu-studio.exe` 和 `snapmaker-orca.exe` 分别对 **1 个真实 `.3mf` + 1 个测试 `.stl`** 执行无头切片，核验：
1. 导出 `.gcode.3mf` 是否包含有效 `Metadata/plate_1.gcode` 与 `Metadata/slice_info.config`；
2. 模板中的层高/温度/耗材参数是否真实写入生成的 G-code 注释头；
3. 是否弹窗/闪窗及耗时基准。

---

## 3. 功能二（F2）：G-code / `.gcode.3mf` 卡片悬停一键发打印机打印

### 3.1 交互设计（简约直观、防误触）

1. **卡片快捷入口增强（`src/renderer/js/views/sliced.js`）**：
   - 在切片卡片 `.card-quick` 首位新增主按钮 `data-sliced-act="send-print"`（图标 `i-printer`，高亮主色样式，与普通模型卡的「用切片软件打开」按钮保持视觉家族一致）。
   - **悬停触发（`.qpop.qprint-pop`）**：新建 `src/renderer/js/components/quickprint.js`，完全复用 `quickopen.js` 的 `body` 挂接 + 自动避让/翻转 + 220ms 位置重校准机制，绝不被 `.card-media { overflow: hidden }` 裁切！
   - **键盘无障碍等价可达**：按钮 `focus` / 回车或点击同样打开同一菜单，支持方向键选择 + `Esc` 关闭。

2. **悬停菜单内容结构**：
   - **头部**：切片文件标题 + 识别来源与盘数（例如 `Bambu Studio · 1 盘 · 42g · 1h 25m`）。
   - **打印机列表（自动排序：兼容空闲 → 兼容忙碌 → 不兼容 → 离线）**：
     - 每台机一行：
       - 状态指示点（绿=空闲可打 / 琥珀=待清床 / 蓝=打印中 / 灰=离线）
       - 主文字：`发送到 <打印机名>`（如 `发送到 拓竹 A1`、`发送到 快造 U1`）
       - 副文字：型号 · 状态 · 喷头/热床温度（如 `空闲 · 26°C / 25°C`）
       - 兼容性徽标：当切片识别的 `slicer` 或 `printerModelId` 与目标打印机品牌不一致时，显示琥珀提示 `机型可能不匹配`（仍可点击但强制弹窗警告确认）。
     - **打印中机器**：行尾显示「入队」标签（接入工作台队列后可直接追加到该机队列；队列未开时提示「打印中，请稍后再试」）。
     - **无打印机时**：显示「尚未配置打印机 · 点击前往设备中心」。

3. **点击后的发送流程（安全闭环）**：
   - **多盘 `.gcode.3mf`（`plateCount > 1`）**：弹出轻量选盘框，列出各盘编号、缩略图（若可取）、克重与预计时长，勾选目标盘后确认发送。
   - **单盘文件**：默认弹出一次极简确认条/轻弹窗（显示文件名、目标机、热床状态提醒“请确认热床已清空”；提供勾选框「本次会话直接发送不再提示」，兼顾效率与防撞头安全！）。
   - **传输反馈**：发送中显示进度提示（上传中 → 启动打印中），完成后 Toast 成功提示，并在切片记录写回 `lastSentAt / lastPrinterId`。
   - **切片详情弹窗与右键菜单**：同步补充「发送到打印机」子菜单。

### 3.2 后端发单引擎加固（核心层改造）

1. **拓竹（`src/core/adapters/bambu.js` & `src/core/printers.js`）**：
   - `sendJob(id, filePath, opts)` 支持 `{ plateIndex = 1, start = true, useAms, amsMapping, bedLeveling, flowCalibration }`。
   - 上传前流式计算文件 `md5` 填入 `project_file` 报文；`param` 动态拼装 `Metadata/plate_${plateIndex}.gcode`（不再写死 `plate_1`）。
   - **连接复用**：若 `this._bambu.get(id)` 的局域网 MQTT 长连接已在线，直接复用该连接下发 `project_file`，避免新建临时连接导致拓竹设备踢掉监控会话。
   - 纯 `.gcode` 发给拓竹：支持上传至 FTPS 后发送 `gcode_file` 指令（并做好失败清晰中文报错，标注拓竹原生推荐 `.gcode.3mf`）。
2. **快造 U1 / Moonraker（`src/core/moonraker.js` & `src/core/printers.js`）**：
   - 若发送的是 `.gcode`：直接流式 multipart 上传至 `/server/files/upload`（`root=gcodes`, `print=true`）。
   - 若发送的是 `.gcode.3mf`：先按 `plateIndex` 从 ZIP 中流式解压 `Metadata/plate_${plateIndex}.gcode` 到临时文件（安全命名 `<safeTitle>_p${plateIndex}.gcode`），上传并启动，完成后立即清理临时文件！（同时保留对支持直接吃 `.gcode.3mf` 固件的兼容开关）。
3. **IPC 契约（三端同步）**：
   - 新增/增强：`slicedSendToPrinter({ slicedId, printerId, plateIndex, start, options })` + 推送事件 `sliced:sendProgress`。
   - `preload.js`、`src/renderer/js/api.js`、主进程三端同步注册，跑 `node tools/check-ipc-contract.js` 验证零漂移。

---

## 4. 功能三（F3）：原生识别与管理 `.stl` 模型文件

### 4.1 格式解析架构（`src/core/modelstl.js`）

- **统一文件判定（`src/core/utils.js`）**：
  - 保留 `isModel3mf(p)`、`isSlicedFile(p)` 向后兼容。
  - 新增 `isModelStl(p)`（`/\.stl$/i`）、`isModelFile(p)`（`isModel3mf(p) || (includeStl && isModelStl(p))`）、`modelFormatOf(p)`（`'3mf' | 'stl'`）。
- **Binary vs ASCII 精确识别（防误判）**：
  - 读文件头 84 字节：取 `uint32LE(80)` 得 `triCount`。
  - **强判定**：若 `fileSize === 84 + triCount * 50` 且 `triCount > 0`，必为 **Binary STL**（哪怕 80 字节 header 以 `solid ` 开头也不会误当 ASCII！）。
  - 否则检测前 512 字节是否含合法文本 `solid` 与 `facet normal`，按 **ASCII STL** 解析；都不符合则返回 `{ ok: false, error: '无效或损坏的 STL 文件' }`（供损坏视图/隔离区接管）。
- **输出数据结构（与 `model3mf.parse3mf` 严格同构）**：
  - 记录层新增 `format: 'stl'`（历史 3MF 记录无此字段时默认为 `'3mf'`，**零迁移成本**）。
  - `meta` 字段：
    ```js
    {
      ...emptyMeta(),
      format: 'stl',
      stlKind: 'binary' | 'ascii',
      objectCount: 1,
      buildItemCount: 1,
      plateCount: 1,
      unit: 'mm',
      triangleCount: 12480,
      bboxMm: [82.4, 65.0, 41.2],     // 长 × 宽 × 高 (mm)
      volumeMm3: 48200.5,             // 封闭网格体积 (mm³)，用于估算参考克重
      stlHeader: 'Exported from ...', // 清洗后的 80 字节头描述
      hasThumbnail: true,
      filamentColors: [],
      filamentTypes: [],
      colorSource: 'none',
    }
    ```
- **安全与性能上限**：
  - 沿用 `MAX_FILE_SIZE`（500 MB）；
  - Binary STL 直接按 `Buffer` 零拷贝遍历，50 万面解析 < 30ms；ASCII STL 逐行流式解析，防大字符串爆内存；超 200 万面时采用固定步长抽样生成缩略图，不卡死 worker。

### 4.2 纯 Node 3D 软件光栅化缩略图引擎（`src/core/stl-thumb.js`）

**为什么自研纯 Node 光栅化而不是外部依赖**：
- 零新增 npm 包、不依赖 Blender、不依赖 Electron 离屏窗口（严守 `src/core/` 纯 Node 架构红线），可直接在 `scan-worker.js` 后台线程与纯 Node 单测里极速运行！

**渲染规格与视觉品质**：
- 画布：`320 × 240` RGBA 缓冲，使用 Node 内置 `zlib.deflateSync` 编码为标准 PNG，直接落盘到 `data/thumbs/<sha1>.png`（完全兼容现有 `ThumbnailService`、缩略图指纹 `thumbprint.js` 和以图搜图 `imghash.js`！）。
- **相机与构图**：经典 3/4 等轴视角（方位角 38°、仰角 26°），按包围盒对角线自动居中缩放占画布 76%，不会裁边也不会过小。
- **材质与打光**：
  - 柔和中性 Studio 渐变背景（与 3MF 缩略图并排时不突兀）；
  - 三点简化光照（主光 + 冷色补光 + 微弱轮廓背光）+ Z-Buffer 深度测试 + 简单背面/双面自适应法线（兼容法线写反的野路子 STL，避免黑成一团！）；
  - 精致的素瓷灰蓝/温灰材质色，表面立体感分明，高模（> 80,000 面）自动按步长抽样或面片快速着色，单张目标耗时 **15–60ms**。

### 4.3 全链路兼容清单（不留死角）

| 子系统 | 改动要点 |
| --- | --- |
| `scanner.js` & `watcher.js` | 放行 `.stl`（受 `settings.scan.includeStl` 控制，默认开启）；`scan-worker.js` 按扩展名分流 `parse3mf` / `parseStl` |
| `thumbs.js` | `parseResult.thumbnail` 已自带 STL 渲染好的 PNG Buffer，直接走既有原子写盘与新鲜度校验逻辑；若渲染失败才降级占位 SVG（角标显示 `STL` 而非 `3MF`） |
| `shapeprint.js` | 扩展 `loadMeshes(filePath)` 支持读取 STL 三角网格 → **实现跨格式同款变体识别**（同一模型的 `.stl` 和 `.3mf` 可自动归为同款！） |
| `slicer.js` & `quickopen.js` | 打开 `.stl` 时直接传路径给拓竹 / 官方 Orca / 快造 Orca（跳过 U1 的 3MF-only 转换管线，文案自动适配「打开 STL」） |
| `grid.js` & `cardSig()` | 仅对 `m.format === 'stl'` 的卡片显示一枚克制的 `STL` 迷你角标（3MF 不加噪声）；`format` 写入 `cardSig()` |
| `detail.js` | 展示 `STL (Binary/ASCII)`、三角面数、包围盒尺寸（`X × Y × Z mm`）、估算体积；隐藏不适用的 3MF 颜色/分盘区 |
| `toolbar.js` & `library.js` & `nlquery.js` | 高级筛选增加「格式：全部 / 3MF / STL」；自然语言搜索支持识别“STL”关键词 |
| 拖拽导入 & 损坏/隔离区 | 窗口拖入支持 `.stl`；损坏 STL 归入「损坏文件」并支持重试/移入隔离区/回收站 |
| `meshopt.js` | 一期对 STL 明确提示当前优化仅支持 3MF（避免把 STL 当 ZIP 解压报错） |

---

## 5. 功能四（F4）：简约灵动动效系统（Motion 2.0）

### 5.1 审美原则："克制的生命力"（Minimalist yet Alive）

参考 Linear、macOS、Raycast 的桌面动效美学：
- **有物理、不浮夸**：用极微弱的 2%–4% 弹簧过冲（`--ease-spring`）代替生硬直线，绝不用廉价大弹跳。
- **快而跟手**：微交互 80–160ms，视图/浮层 180–240ms，农场模式切换 260ms，绝不拖慢高频操作。
- **单帧单焦点**：沿用并强化 `motion.js` 铁律——同一时刻只表达一件事，绝不与 View Transitions 或拼贴飞入叠加。
- **100% 可降级、可一键关闭**：
  - `full`：完整简约灵动动效；
  - `reduced`：去除位移、过冲与循环呼吸光效，仅保留柔和 `opacity` 淡入；
  - `off`：零 `element.animate()`、CSS 全短路，瞬间静止。

### 5.2 新增设计令牌（`src/renderer/styles/base.css`）

不改动既有 `--ease`（保护原有 56 条过渡），在 Motion 专用令牌区扩展：
```css
--ease-ui:       cubic-bezier(.2, .7, .3, 1);     /* 既有：标准丝滑 */
--ease-spring:   cubic-bezier(.22, 1.12, .36, 1); /* 新增：微弹性过冲，用于收藏/徽标/胶囊 */
--ease-out-expo: cubic-bezier(.16, 1, .3, 1);     /* 新增：高级指数减速，用于抽屉/弹窗/工作台切入 */
--ease-snap:     cubic-bezier(.2, .9, .2, 1);     /* 新增：利落滑动，用于侧栏指示条与分段切换 */
--dur-micro:     120ms;
--dur-spring:    220ms;
--dur-mode:      260ms;
```

### 5.3 精选 12 项灵动动效清单

| 维度 | # | 动效名称 | 具体表现与技术实现 | `reduced` 降级 |
| --- | --- | --- | --- | --- |
| **一、空间连续性** | 1 | **侧栏滑动指示条** | 切换侧栏主视图/分类时，高亮指示条记录旧激活项 `top/height`，重渲染后用 WAAPI `transform: translateY() scaleY()` 180ms `--ease-snap` 滑到新项（零 Observer） | 无位移直接切 |
| | 2 | **分段控件滑动胶囊** | 网格/列表切换、工作台左栏 Tab 的激活底块沿 X 轴丝滑平移 | 淡入切换 |
| | 3 | **工作台模式空间转场** | 切换标准库 ⇄ 农场工作台时，260ms `--ease-out-expo` 分层错峰浮现（标题栏色彩过渡 → 左右栏 12px 轻推入 → 中区渐显），退出时平滑收拢 | 140ms 纯淡入 |
| **二、卡片触感** | 4 | **缩略图呼吸微缩放 + 顶边微光** | 网格卡片 hover 时保持 `-2px` 抬起，内部 `.card-img` 做极克制 `scale(1.035)`（220ms `--ease-out-expo`）+ 顶部 1px 极淡玻璃高光浮现（纯 `transform`/`opacity`） | 仅边框/背景微变 |
| | 5 | **收藏星标弹簧跃动** | 点击收藏时星标做 `scale(0.82 → 1.18 → 1)`（220ms `--ease-spring`）+ 一次极淡金色光环扩散消散 | 140ms 透明度脉冲 |
| | 6 | **轻柔交错列表入场** | 筛选/分类切换结果 ≤ 60 张且未开拼贴飞入时，首屏可见卡片做 8px 轻柔上浮交错淡入（间隔 12ms，总错峰上限 160ms）；拼贴飞入开启时自动让位 | 整块纯淡入 |
| **三、浮层质感** | 7 | **详情抽屉与弹窗指数滑入** | `#detail` 右侧抽屉 18px 滑入 + 弹窗 `scale(0.97) translateY(8px) → none`（200ms `--ease-out-expo`），关闭时快速 140ms 收回 | 纯淡入淡出 |
| | 8 | **悬停菜单方向感知伸展** | `.qpop`（切片打开 / 一键打印）根据上翻或下展方向，从触发按钮侧 `scale(0.96) translateY(±6px)` 顺势弹出 | 纯淡入 |
| | 9 | **批量操作条与 Toast 弹性浮起** | `#bulkbar` 多选出现时从底部 `--ease-spring` 轻弹浮出，选中数变动触发一次 `pulse`；Toast 进场带轻推 + 底部极细倒计时进度线 | 纯淡入 |
| **四、农场生命感** | 10 | **打印机运行态呼吸光晕** | 打印中设备的状态点柔和呼吸（2.4s 低频 `opacity`），进度条内层 `transform: translateX()` 极淡微光流过；空闲/离线完全静止零消耗 | 静止常亮 |
| | 11 | **仪表数值平滑跳动** | 统计条、工作台 KPI 与进度百分比变化时使用 `rAF` 短时插值（≤180ms）+ `tabular-nums`，数字变化顺滑如仪表盘 | 直接刷新数字 |
| **五、拖拽交互** | 12 | **磁吸投放确认反馈** | 拖拽模型到分类/标签，或拖拽待产任务到打印机卡片时，目标卡片柔和边框呼吸高亮；松手成功触发目标卡片一次弹簧 `pulse('ok')` + 轻光波确认 | 边框静态高亮 |

### 5.4 性能与兼容性硬守则
- **严禁触碰的 CSS 属性**：所有动画仅允许驱动 `transform`、`opacity`、`stroke-dashoffset`；严禁动画 `width`/`height`/`top`/`left`/`margin`/`box-shadow`。
- **绝不引入全局 Observer**：所有动画由明确的事件触发（点击、状态切换、渲染回调），不挂全局 `MutationObserver`/`ResizeObserver`。
- **诊断字段扩展**：`window.__printshelfMotion` 新增 `slide`、`cascade`、`modeSwitch`、`microSpring` 计数器，供专门的 `tools/probe-motion-v2.js` 探针在 `full / reduced / off` 三档下自动断言！
- **与拼贴飞入（42 号）互斥**：开启 `sizeMosaicFly` 切回全部模型时，自动跳过交错列表入场与 View Transition，绝不叠两层动画。

---

## 6. 新增 / 修改文件清单与 IPC 契约规划

### 6.1 核心层（`src/core/`，纯 Node）
| 文件 | 类型 | 职责 |
| --- | --- | --- |
| `src/core/modelstl.js` | 新增 | Binary/ASCII STL 解析、元数据与几何统计 |
| `src/core/stl-thumb.js` | 新增 | 纯 Node 软件 Z-Buffer 光栅化 + PNG 编码器 |
| `src/core/slicer-presets.js` | 新增 | 统一读取 Bambu Studio + Snapmaker Orca / OrcaSlicer 预设继承链（复用 `orcapresets.js` 能力） |
| `src/core/farm-templates.js` | 新增 | 模板 3MF 导入、校验、身份证解析与本地快照存储 |
| `src/core/farm-slicer.js` | 新增 | 拓竹 / 快造无头 CLI 批量切片调度、品牌路由、缩略图回填、超时/取消清理 |
| `src/core/farm-queue.js` | 新增 | 农场生产队列、拆单、清床锁、智能匹配分配、错峰加热调度、持久化 |
| `src/core/utils.js` / `scanner.js` / `watcher.js` / `scan-worker.js` / `shapeprint.js` / `thumbs.js` / `slicer.js` | 修改 | 全面支持 `.stl` 与跨格式几何指纹 |
| `src/core/printers.js` / `adapters/bambu.js` / `moonraker.js` / `sliced.js` | 修改 | 多盘发送、MD5、MQTT 复用、Moonraker 自动抽 `.gcode`、记录发送历史 |
| `src/core/constants.js` / `paths.js` | 修改 | 新增 `scan.includeStl`、`farm.*` 默认设置与农场数据目录路径 |

### 6.2 渲染层（`src/renderer/`，ESM）
| 文件 | 类型 | 职责 |
| --- | --- | --- |
| `src/renderer/js/components/quickprint.js` | 新增 | 切片卡片悬停一键发打印机菜单（复用 `quickopen.js` 架构） |
| `src/renderer/js/views/workbench.js` | 新增 | 3D 打印农场工作台主视图（左模型模板仓 + 中切片队列 + 右机群指挥墙 + ETA 时间轴） |
| `src/renderer/styles/workbench.css` | 新增 | 精密工业控制台视觉体系（独立作用域 `html[data-workspace="farm"]`） |
| `src/renderer/js/views/sliced.js` / `grid.js` / `detail.js` / `toolbar.js` / `sidebar.js` / `settings.js` / `app.js` / `state.js` | 修改 | 接入工作台切换入口、STL 角标/筛选/详情、切片一键打印入口、设置项 |
| `src/renderer/js/components/motion.js` / `styles/motion.css` / `styles/base.css` | 修改 | Motion 2.0 令牌与 12 项灵动动效 |
| `src/renderer/locales/en-US.js` | 修改 | 补齐所有新增中→英双语词条，跑 `node tools/i18n-missing.js` 归零 |

### 6.3 新增 IPC 方法与事件（`preload.js` ↔ `api.js` ↔ 主进程三端同步）
- **G-code 一键打印**：`slicedSendToPrinter`、`slicedListPrintersFor`；事件 `sliced:sendProgress`。
- **农场工作台**：
  - 模板：`farmTemplatesList`、`farmTemplateImport`、`farmTemplateRemove`、`farmTemplateSetDefault`；
  - 无头切片：`farmSliceBatch`、`farmSliceCancel`、`farmSliceStatus`；事件 `farm:sliceProgress`；
  - 队列与机群：`farmQueueState`、`farmQueueAdd`、`farmQueueRemove`、`farmQueueReorder`、`farmQueueAutoAssign`、`farmQueueAssign`、`farmQueueStartBatch`、`farmQueuePauseAll`、`farmPrinterClearBed`、`farmPrinterRequeueFailed`；事件 `farm:queueChanged`。

---

## 7. 验证与验收标准（每阶段强制门禁）

每个阶段交付前必须全部通过以下验证（严禁触碰真实 `data/`，统一使用 `PRINTSHELF_DATA_DIR` 隔离目录）：

1. **静态与契约门禁**：
   - `node tools/syntax-check.js`（全仓 0 语法错误）
   - `node tools/check-ipc-contract.js`（preload ↔ IPC ↔ api 零遗漏）
   - `node tools/i18n-missing.js`（中英词条 0 缺失）
   - `npm run selftest` 全绿 + `npm run test:ui`（静态契约 + 大库性能全绿）
2. **新增纯 Node 单测套件（挂载进 `selftest`）**：
   - `tests/stl-tests.js`：Binary STL / ASCII STL / 含 `solid` 头的 Binary STL / 截断坏文件 / 包围盒体积 / 纯 Node PNG 渲染输出合法性 / STL↔3MF 跨格式 `shapeprint` 同款识别。
   - `tests/sliced-send-tests.js`：拓竹多盘 `project_file` 报文 + MD5、快造 `.gcode.3mf` 自动抽盘上传与临时文件清理、不兼容机型告警判定。
   - `tests/farm-tests.js`：模板 3MF 解析与 `different_settings_to_system` 保留、品牌切片路由（拓竹/快造）、份数拆单、清床锁拦截、错峰加热时间编排、库存预检计算。
3. **Electron 真实 DOM 走查探针 + 截图标检（看图确认）**：
   - `tools/probe-stl-ui.js`：STL 缩略图渲染、角标、格式筛选、详情尺寸展示。
   - `tools/probe-sliced-send.js`：切片卡片悬停弹出打印机列表、空闲/忙碌/不兼容态显示、mock 发送与选盘弹窗。
   - `tools/probe-workbench.js`：切入/切出工作台、原模型库状态无损恢复、模板导入、mock 批量切片、智能分配、清床锁与拖拽指派（1440×900 与 1100×800 双分辨率截图）。
   - `tools/probe-motion-v2.js`：`full / reduced / off` 三档下断言 `window.__printshelfMotion`、确认 `off` 档 `animate()` 调用数为 0、确认无与 `sizeMosaicFly` 叠加。
4. **真机 CLI 切片实测（阶段 3 前置）**：
   - `tools/probe-cli-slice.js`：使用本机已安装的 `bambu-studio.exe` 与 `snapmaker-orca.exe` 对真实 3MF/STL 跑通无头切片并校验 G-code 产物。

---

## 8. 风险清单与待用户拍板事项

### 风险与缓解
1. **切片软件版本升级导致 CLI 参数微调**：通过 `farm-slicer.js` 内置适配器 + `probe-cli-slice.js` 启动前自检隔离风险，失败时把完整命令行与 stderr 摘要展示给用户，绝不吞错。
2. **真机打印安全风险**：发单与错峰开打属于操作实体硬件的高风险动作，因此默认强制开启「清床安全锁」与「发单确认」，不会在无人确认的情况下强行顶掉正在打印的机器或在未清床上开打。
3. **超大 STL 阻塞扫描**：放在 `scan-worker.js` 子线程 + 超过 8 万面渲染抽样 + 500MB 硬上限，保证 UI 始终 60fps 流畅。

### 开工前请确认以下 5 个决策点
1. **分阶段节奏**：是否同意按 **阶段 1（STL）→ 阶段 2（G-code 悬停一键打印）→ 阶段 3（农场工作台 + 模板 3MF 无头切片）→ 阶段 4（Motion 2.0 动效）** 依次落地交付，每阶段跑完自检与截图验收？
2. **工作台视觉风格**：切入工作台模式时，默认采用「专属工业暗夜精密风格（右上角可切换跟随主主题）」，还是默认跟随软件当前的浅色/深色主题？
3. **一键打印与清床锁默认策略**：
   - 切片卡片悬停点某台打印机 → 默认弹极简确认（带“本次会话不再提示”勾选）是否合适？
   - 打印机完工后的「待清床锁（需点“已清床”才能继续自动派单）」默认开启是否认可？
4. **模板 3MF 组织方式**：一套模板 3MF 绑定一种品牌/机型（用户可导入多套模板，比如「拓竹 A1 PLA 0.2」「快造 U1 PETG 0.2」），批量切片时按目标机器自动选用对应模板，是否符合你的工作流？
5. **STL 扫描默认行为**：升级后在「设置 → 扫描」默认开启「同时扫描 STL 模型」（下次扫描时增量入库，不动现有 3MF 记录），是否同意？
