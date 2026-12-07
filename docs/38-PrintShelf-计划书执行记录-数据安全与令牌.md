# PrintShelf 计划书执行记录（docs/36 + docs/37）

- 日期：2026-12-08
- 基线：1.2.9（提交 e6edecf）
- 范围：先执行 37 号的两项 P1 与阶段 B 的输入边界，再按 36 号做阶段 0 基线与阶段 1 的令牌补齐
- 原则：不改数据语义、不触发真实打印机、不碰用户真实模型库；所有测试写在系统临时目录

---

## 一、37 号：代码审查整改

### 1. DATA-01 设置文件损坏留底（已完成）

**问题**：`settings.json` 语法损坏时被当作空对象，默认配置直接覆盖原文件，没有 corrupt 副本，与 `library.json` 的保护策略不一致。

**实现**（`src/core/store.js`）：

- 判定范围扩大：JSON 解析失败、根节点为数组/字符串/null 都算无效配置
- 覆盖前先 `_preserveCorrupt(p.settings, '设置文件')`，副本名沿用 `settings.json.corrupt-YYYYMMDD-HHmmss-SSS`
- 留底失败直接抛错并停止启动，原文件一个字节都不动
- 留底成功后用默认设置继续启动，记录 `store.recovery = { kind:'settings-corrupt', scope:'settings', file, backup, message }`
- `services.bootstrap()` 把 `recovery` 传给渲染层；启动后弹一条可读提示，带「打开数据目录」按钮（15 秒）
- 「文件不可读」仍按原策略停止启动，不写任何东西

**测试**（`tests/hardening-129-tests.js`）：语法损坏、数组/字符串/null 根节点、不可读、留底失败、首次安装五种场景；断言原字节逐字节保留、留底名毫秒定宽、失败时原文件不变。

**Electron 真机验证**（隔离数据目录）：放入 34 字节的损坏 settings.json 后启动，界面弹出 `toast-warn`「设置文件已损坏，已用默认设置启动；原文件已另存为 settings.json.corrupt-20261208-012239-661…」并带「打开数据目录」按钮；目录里 corrupt 副本 34 字节与原内容一致，settings.json 已重建为默认配置。

### 2. SEC-01 来源链接协议白名单（已完成）

**问题**：导入记录的 `sourceUrls` 可携带 `file:///C:/Windows/win.ini` 等任意 URI，打开来源时直接交给 `shell.openExternal`。

**实现**（新增 `src/core/safe-url.js`）：

- `safeWebUrl()`：只放行 http/https、公网域名；拒绝 file/javascript/data/自定义协议、无主机、带账号密码、IP 字面量、localhost、`.local`、内网短名、超过 2048 字符
- `trustedSourceUrl()`：在 safeWebUrl 之上要求是 MakerWorld / Printables / Thingiverse / Cults3D / MyMiniFactory / Thangs 的作品页（复用 `model3mf.isModelPage` 的逐站路径规则）
- `sanitizeRecordSources()`：导入时清理 `sourceUrl` 与 `sourceUrls`，合法的保留、非法的丢弃，返回清理数量
- 打开链路三处校验：`resolveRecordSource` 返回前、`openSource` 调用 `openExternal` 前、`openExternal` 入口本身
- 用户手填的网页（`sourceUrlAuto !== true`）允许非平台域名，但仍限 http(s)；自动回填的来源必须是平台作品页
- 失败提示为「来源链接无效，已阻止打开」，不静默清空、不把原 URI 交给系统

**测试**：14 类恶意/畸形 URL、7 个平台作品页、6 类欺骗域名；导入含 file/javascript 来源的索引后字段被清洗且计数正确；`resolveRecordSource` 对旧数据里的 file 链接返回 null。

### 3. 阶段 B 输入边界（已完成核心项）

- **导入 schema**：`validateLibraryRecords` 增加字段级上限（name 300 / path 4096 / note 4000 / sourceUrl 2048 等）、类型校验、sourceUrls 必须是对象、分类/标签/视图条目数上限
- **温度边界**：`PrinterService.setTemp` 在主进程再校验一次，喷嘴 0–350℃、热床 0–150℃、拒绝负数/非数字/空参数。渲染层的 min/max 不再是唯一防线，避免 `M104 S9999` 这类指令真的发到打印机
- **IPC 入口兜底**：单参数超过 2MB、数组超过 20000 项直接拒绝，避免极端输入拖死主进程

**验收**：`node tests/hardening-129-tests.js` → **61 通过 / 0 失败**，已加入 `npm run selftest` 链路。

### 4. 未做与理由

- 阶段 C（Store 同步写的主线程耗时采样）：计划书自己要求「先采样再决定」，本轮没有真实大库长时间采样环境，留到下一批
- 阶段 B 的「各 JSON 恢复策略一致性」：filaments / receipts / sliced 已各自实现 corrupt 留底 + recovery 状态，本轮只做了确认，没有改动

---

## 二、36 号：UI/UX 重写

### 阶段 0：基线盘点（已完成）

在隔离数据目录（188 个模型）里用 1600×1000 实测：

| 页面 | 实测 | 结论 |
| --- | --- | --- |
| 重复文件 | 内容区 1368px，最宽子块 1310px，填充率 0.96 | 不存在「内容偏左、右侧大留白」，此前 B 批已修 |
| 设备中心 | 左栏约 277px、右栏自适应铺满；加载后布局稳定 | 布局正常，缺的是首屏加载态（已补） |
| 详情抽屉 | 标题/状态/主操作已 sticky 置顶（detail.js 152–164 行） | 36 号要求的「常用操作置顶」已具备 |
| 损坏文件 | 空状态含「扫描时解析失败的 3MF 会出现在这里…」+ 每行重试/修复/隔离 | 空态指引已具备 |
| 设置 | 左分组导航 + 右内容，更新/关于分区清晰 | 与「可搜索分组页」仍有差距，留待阶段 4 |

### 阶段 1：设计令牌与组件（补齐本批）

- `base.css` 新增 8px 基准间距令牌：`--sp-1/2/3/4/5/6/8`（4/8/12/16/20/24/32）
- 新增 `prefers-contrast: more` 高对比映射：加粗边框、提亮次级文字，不改布局与主色
- 设备中心补首屏骨架（`.dh-skel-card` + 标题/详情骨架块），不再出现「打开后先空白再跳内容」
- 现有令牌盘点：110 个变量已覆盖背景/表面/浮层/正文/次级/分隔/主色/危险/成功/警告/焦点环/阴影/圆角/动效，浅色与深色完整映射，本轮只补缺项，没有另起一套

### 阶段 2–5：未做，下一批计划

按 36 号的顺序，下一批从阶段 2 开始：

1. 全局壳层：侧栏 232–248px、工具栏 64–72px、窄屏抽屉切换后自动关闭
2. 模型库：高级筛选折叠 + 生效条件数、空结果一键清除筛选、120 条分批与懒加载回归
3. 详情：成本/来源/副本按区块折叠，长内容独立滚动（当前是整块滚动）
4. 设备：确认对话框、温度即时校验文案、离线/连接失败状态细分
5. 设置：改成可搜索分组页；危险动作集中到数据管理
6. 可达性：可点击目标 36px（当前主按钮 32px、小按钮 28px）需要连同工具栏高度一起调整，属于会动布局的改动，单独一批做并逐页截图回归

---

## 三、回归结果

- `node tools/syntax-check.js`：245 文件，0 语法错误
- `node tests/run-tests.js`：68 通过 / 0 失败
- `node tests/core-hardening-tests.js`：82 通过 / 0 失败
- `node tests/updater-tests.js`：32 通过 / 0 失败
- `node tests/source-url-tests.js`：44 通过 / 0 失败
- `node tests/printer-tests.js`：79 通过 / 0 失败
- `node tests/hardening-129-tests.js`：61 通过 / 0 失败
- `node tools/check-ipc-contract.js`：183 方法 / 26 事件一致
- `node tests/ui-p0-static-tests.js`：37/37 通过
- Electron 截图：设置页（1280×900）与设备中心（1600×1000）布局正常
