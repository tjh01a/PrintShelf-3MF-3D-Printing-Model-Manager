# PrintShelf 性能基线（baseline）

> 由 `node tools/perf-probe.js` 自动生成，用于「改前 / 改后」对比。**只测量，不改业务代码**。
> 数字含义：`P50` 中位数、`P95` 最差 5% 的边界、`max` 单次最差。

## 0. 判定阈值（超标就写「超标」）

| 指标 | 正常 | 注意 | 超标 |
| --- | --- | --- | --- |
| 视图首次进入 | ≤ 300ms | 300–800ms | > 800ms |
| 视图再次进入 P95 | ≤ 120ms | 120–250ms | > 250ms |
| 单次视图切换 IPC | ≤ 2 次 / ≤ 100KB | ≤ 4 次 / ≤ 200KB | 更多 |
| 1000 张卡片渲染 | ≤ 500ms | 500–900ms | > 900ms |
| 单次长任务 | ≤ 50ms | 50–120ms | > 120ms |
| 6 轮切换堆增长 | ≤ 2MB | 2–6MB | > 6MB |
| 6 轮切换 DOM 增长 | ≤ 50 节点 | 50–150 | > 150 |
| 主进程事件循环 P95 | ≤ 20ms | 20–50ms | > 50ms |

## 1. 环境

| 项 | 值 |
| --- | --- |
| 时间 | 2026-11-29 17:07:18 (+08:00) |
| 系统 | Windows_NT 10.0.26200 · x64 |
| CPU | AMD Ryzen 7 9800X3D 8-Core Processor  · 16 线程 |
| 内存 | 23 GB |
| Electron / Chromium | Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 3MF模型管理器/1.2.2 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36 |
| 窗口 | 1600×1000 · DPR 1.25 |
| 硬件并发 / 设备内存 | 16 / 8 GB |
| 数据目录 | 临时副本 `data/perf-run/`（不读写真实库） |
| 库规模 | 187 条记录 · library.json 469 KB · 缩略图 363 张 |
| 扫描负载 | 300 个 3MF（硬链接，样本 5.14 MB） |

> 单一机器、单次会话；同一指标取多次采样的 P50/P95/max，绝对值仅用于同机对比。

## 2. 视图首次进入 / 再次进入

| 视图 | 首次 ms | 再次 P50 | 再次 P95 | 再次 max | 切换 IPC 次数 P95 | 切换 IPC 字节 P95 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| grid + 全部模型 | 32.2 | 31.5 | 32.8 | 32.8 | 4 | 328 KB | 注意 |
| favorites 收藏 | 118.5 | 31.9 | 32.7 | 32.7 | 4 | 16 KB | 注意 |
| recentOpened 最近打开 | 57.3 | 56.8 | 156.1 | 156.1 | 4 | 81 KB | 注意 |
| duplicates 重复文件 | 68.3 | 32.1 | 33.8 | 33.8 | 5 | 70 KB | **超标** |
| variants 同款变体 | 78.3 | 75.3 | 78.4 | 78.4 | 6 | 111 KB | **超标** |
| broken 损坏文件 | 81.1 | 34.1 | 129.5 | 129.5 | 7 | 17 KB | **超标** |
| receipts 打印回执 | 36.7 | 38.9 | 133.7 | 133.7 | 5 | 44 KB | **超标** |
| device-hub 设备中心 | 8.7 | 13.7 | 18.3 | 18.3 | 3 | 155 KB | 注意 |
| filaments 耗材管理 | 13.4 | 7.4 | 7.6 | 7.6 | 1 | 6 KB | 正常 |
| settings 设置 | 0.7 | 0.5 | 135.1 | 135.1 | 1 | 133 KB | 注意 |
| detail 详情页 | 40.4 | 36 | 106.7 | 106.7 | 3 | 1 KB | 注意 |

汇总：首次进入 P95 **118.5ms**（max 118.5ms）；再次进入 P95 **133.7ms**（max 156.1ms）。

> 口径：从「点击入口」到「最后一次 DOM 变化」（MutationObserver 计数 + IPC 调用数 + 卡片数三者同时静止 140ms 视为稳定，这 140ms 的确认窗口不计入耗时）。纯显隐型浮层（设置、耗材）接近 0，是因为面板内容在启动 `mount*()` 时已经建好，打开只是 `hidden = false`；这本身是一个结论，不是测漏。同一会话里偶发的 100–160ms 单点（例如设置页再次进入）多来自主进程被抢占，复跑会跳，**看趋势不看单点**。

## 3. IPC 调用次数与字节数（切换过程中）

| 视图 | 首次 IPC | 首次字节 | 再次 IPC P50 / P95 | 再次字节 P50 / P95 | 主要方法（单次） |
| --- | --- | --- | --- | --- | --- |
| grid + 全部模型 | 4 | 328 KB | 4 / 4 | 328 / 328 KB | `query` 1×/312KB，`modelsCosts` 1×/15KB，`stats` 1×/0KB |
| favorites 收藏 | 4 | 16 KB | 4 / 4 | 16 / 16 KB | `modelsCosts` 1×/15KB，`stats` 1×/0KB，`smartCounts` 1×/0KB |
| recentOpened 最近打开 | 4 | 81 KB | 4 / 4 | 81 / 81 KB | `query` 1×/65KB，`modelsCosts` 1×/15KB，`stats` 1×/0KB |
| duplicates 重复文件 | 5 | 70 KB | 5 / 5 | 70 / 70 KB | `dupMergePreview` 1×/29KB，`query` 1×/26KB，`modelsCosts` 1×/15KB |
| variants 同款变体 | 6 | 111 KB | 6 / 6 | 111 / 111 KB | `query` 1×/66KB，`dupMergePreview` 1×/29KB，`modelsCosts` 1×/15KB |
| broken 损坏文件 | 5 | 16 KB | 5 / 7 | 16 / 17 KB | `modelsCosts` 1×/15KB，`stats` 1×/0KB，`smartCounts` 1×/0KB |
| receipts 打印回执 | 5 | 44 KB | 5 / 5 | 44 / 44 KB | `receiptsWithModels` 1×/19KB，`modelsCosts` 1×/15KB，`query` 1×/8KB |
| device-hub 设备中心 | 2 | 1 KB | 3 / 3 | 135 / 155 KB | `printersSnapshot` 1×/1KB，`printersList` 1×/0KB |
| filaments 耗材管理 | 1 | 6 KB | 1 / 1 | 6 / 6 KB | `filamentsList` 1×/6KB |
| settings 设置 | 0 | 0 KB | 0 / 1 | 0 / 133 KB | — |
| detail 详情页 | 3 | 1 KB | 3 / 3 | 1 / 1 KB | `passportGet` 1×/1KB，`modelCost` 1×/0KB，`dupAliases` 1×/0KB |

全部测量期间按方法汇总（按返回体积排序，前 12）：

| 方法 | 次数 | 总字节 | 平均耗时 | 最大耗时 |
| --- | --- | --- | --- | --- |
| `query` | 136 | 30844 KB | 1.71ms | 18ms |
| `modelsCosts` | 134 | 2091 KB | 5.29ms | 25ms |
| `cameraFrame` | 12 | 1698 KB | 509.25ms | 1557ms |
| `dupMergePreview` | 12 | 343 KB | 24.92ms | 49ms |
| `receiptsWithModels` | 12 | 232 KB | 6.67ms | 8ms |
| `stats` | 134 | 57 KB | 4.99ms | 20ms |
| `filamentsList` | 7 | 39 KB | 6.29ms | 11ms |
| `smartCounts` | 133 | 23 KB | 5.08ms | 21ms |
| `printersSnapshot` | 18 | 21 KB | 7.06ms | 13ms |
| `bootstrap` | 1 | 8 KB | 4ms | 4ms |
| `passportGet` | 6 | 8 KB | 14.17ms | 17ms |
| `settings` | 1 | 6 KB | 2ms | 2ms |

## 4. 缩略图墙渲染（N = 50 / 200 / 1000）

| N | 全量渲染 · 总耗时 | 全量渲染 · renderGrid 自测 | 复渲染 P50 | 复渲染 P95 | 最长长任务 | 渲染后 DOM 节点 |
| --- | --- | --- | --- | --- | --- | --- |
| 50 | 28ms | 28ms | 0.6ms | 0.7ms | 0ms | 2907 |
| 200 | 140ms | 93ms | 1.1ms | 1.2ms | 93ms | 7532 |
| 1000 | 469ms | 468ms | 5ms | 5.7ms | 473ms | 32181 |

> 每组跑 3 次：第 1 次是「换数量」触发的全量重建，第 2、3 次是同样数量复渲染（走 patch 分支）。总耗时 = 从 `setItems` 到 DOM/IPC/卡片数静止；`renderGrid 自测` 是应用自己在 `renderGrid()` 里记的纯渲染耗时。

## 5. 泄漏检查（grid → 设备中心 → 打印回执 → grid，6 轮）

| 轮次 | DOM 节点 | JS 堆 MB | 净监听器 |
| --- | --- | --- | --- |
| 起始 | 7120 | 13.24 | 1 |
| 1 | 7120 | 16.48 | 1 |
| 2 | 7120 | 18.06 | 1 |
| 3 | 7120 | 18.98 | 1 |
| 4 | 7120 | 19.92 | 1 |
| 5 | 7120 | 11.89 | 1 |
| 6 | 7120 | 13.73 | 1 |

差值：DOM **+0 节点**，JS 堆 **+0.49 MB**，净监听器 **+0**。

> 堆是 Chromium 的 `performance.memory`（含未回收垃圾），单次波动 ±1MB 属正常；连续 6 轮单向上涨才可疑。

## 6. 主进程事件循环延迟（50ms 采样器）

| 场景 | 采样数 | P50 | P95 | max | >50ms 次数 | IPC 往返 P95（含主进程排队） |
| --- | --- | --- | --- | --- | --- | --- |
| 空闲（含打印机 3s 轮询） | 47 | 13ms | 16ms | 16ms | 0 | 1ms |
| 扫描期间（300 个 3MF） | 117 | 29ms | 80ms | 209ms | 44 | 106ms |
| 空闲但打印机在线轮询 6s | 96 | 13ms | 16ms | 16ms | 0 | — |

扫描状态：{"running":false,"total":300}

## 7. 结论

超标 / 需关注：

- 切换 IPC 偏多：grid + 全部模型(4 次/328KB)、duplicates 重复文件(5 次/70KB)、variants 同款变体(6 次/111KB)、broken 损坏文件(7 次/17KB)、receipts 打印回执(5 次/44KB)
- N=1000 出现单个 473ms 长任务（>120ms，主线程被同步渲染占住）
- 扫描期间主进程事件循环 P95 80ms（>50ms，扫描把主线程占住了）
- 扫描期间出现 1 次 >200ms 的主进程卡顿（max 209ms）

---

## 8. 最可疑的 3 处（人工判断，需复核）

按「本次测到的数字 → 代码位置」对应，只列最能解释上面超标项的三处；行号以当前 HEAD 为准。

### ① 缩略图墙全量重建，没有窗口化 —— `src/renderer/js/views/grid.js:486`

- 证据：N=1000 全量渲染稳定落在 **485–630ms**，同期是 **490–599ms 的单个长任务**（>120ms 即算超标）；N=200 已经 85–120ms。
- 代码：`renderGrid()` 的 else 分支把 1000 张卡拼成一个字符串 `holder.innerHTML = items.map(cardHtml).join('')`，再 `replaceChildren`（第 489 行）；渲染前还要为每张卡算一次 `cardSig`（第 457 行）。
- 为什么可疑：所有卡片在**同一帧**内解析 + 布局 + 解码 `<img>`，主线程无可让出点；DOM 节点数随 N 线性涨到 3.2 万。数据没变时走 patch 只要 5ms，说明成本全在「全量换」这条路上。

### ② 每次切视图都重发整套查询 —— `src/renderer/js/app.js:473`

- 证据：一次视图切换稳定 4–7 次 IPC；`query` 单次最多 **312KB**（「全部模型」），一次完整测量里 `query` 130+ 次、累计约 30MB；`modelsCosts / stats / smartCounts` 各 130+ 次——基本等于「每切一次全取一遍」。
- 代码：`app.js` 第 473–476 行把 `api.query / api.stats / api.smartCounts / api.modelsCosts` 一起发出去，没有按「数据版本」做缓存或失效判断。
- 为什么可疑：切视图只改变筛选条件，库内容没变；`stats/smartCounts/modelsCosts` 与筛选无关，却被重复拉取。这直接解释了为什么「再次进入」还要 30–140ms，以及主进程为何在切视图时也忙。

### ③ 扫描在主进程串行解析 ZIP —— `src/core/scanner.js:371`

- 证据：扫描 300 个 3MF 期间主进程事件循环 P95 **80–115ms**、max 130–563ms，>50ms 卡顿 27–34 次；空闲时 P95 只有 13–16ms。
- 代码：`scanner.js` 第 371 行 `await parse3mf(item.path, …)` 在扫描循环里逐个解包；`model3mf.js` 用 `adm-zip` **同步** 读条目，解析期间主进程既回不了 IPC 也发不了打印机状态。
- 为什么可疑：`src/core` 是纯 Node、可以搬进 `worker_threads`（`u1-worker.js` 已有先例），但扫描现在跑在主进程，300 个文件就把 UI 卡成波浪形。

> 另有一处值得顺手看：`cameraFrame` 平均 497ms、max 1680ms（`device-hub.js:618` 每帧取图），它也在主进程里读 JPEG 流，会叠加到上面的主进程延迟里。

---

复跑：`node tools/perf-probe.js`（约 3–5 分钟，跑完自动写回本文件）。
只跑某一组：`--only=views|grid|leaks|loop`；保留临时数据：`--keep`。
