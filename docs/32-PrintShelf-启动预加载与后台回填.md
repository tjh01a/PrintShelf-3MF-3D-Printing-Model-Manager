# PrintShelf 启动预加载与后台回填（2026-12-06）

## 1. 用户看到的问题

机械硬盘上双击打开 PrintShelf，启动动画很快过去，真正进入主界面后还要卡 3–4 秒；
首屏缩略图一张张冒出来，期间滚动和点击都不顺。

原来的加载动画只是「按时长展示」，没有承担真实加载；数据查询、卡片渲染和缩略图读取
都压在动画淡出之后，所以硬盘越慢，进软件后的卡顿越明显。

## 2. 两个实际根因

### 2.1 首屏缩略图在动画结束后才开始读

`renderGrid()` 先插入卡片 DOM，图片由 `IntersectionObserver` 懒加载。启动动画在
`finishBoot()` 后 280ms 淡出，而图片读取/解码是之后才发生。机械硬盘随机读 20–30 张
小图，正好就是用户感知的「进软件后卡几秒」。

### 2.2 旧库回填在主线程解析 194 个 3MF

用户当前 `library.json` 里：

- 194 条记录没有 `meta.weightG`
- 84 条没有 `sourceUrl`
- 4 条没有 `filamentColors`

`scheduleWeightBackfill()` 原来在 1.8 秒后就调用 `backfillWeights()`，`backfillSourceUrls()`
在 2.4 秒后跑；这两个函数都直接在主进程调用 `parse3mf()` 同步解 3MF。单条约 15ms，
194 条就是约 3 秒的主线程占用，和用户看到的卡顿完全吻合。

## 3. 改法

### 3.1 主进程先预热首屏缩略图

`electron/main.js`：

- `prewarmFirstScreenThumbs()`：按默认排序 `createdAt desc` 取前 30 条，读 `data/thumbs`
  文件并塞进 32MB LRU `thumbCache`。
- 在 `services.init()` 后调用，最多等 1.2 秒；超时后剩余读取继续在后台完成。
- 这样渲染层随后请求 `shelf://thumbs/...` 时直接命中内存，不再重新随机读盘。

### 3.2 渲染层等首屏图片解码完再淡出

`src/renderer/js/app.js`：

- `runRefresh()` 的 `finally` 里，只有 `#content` 真有卡片（或库为空）才允许收动画；
  早期挂载阶段的空刷新不会提前关掉遮罩。
- `preloadFirstScreenThumbs()`：取前 30 张 `.card-img`，直接设置 `src`、`loading='eager'`，
  然后 `await img.decode()`；最多等 5 秒。
- 完成后才 `finishBoot('ready')`。机械硬盘上的图片读取/解码发生在启动遮罩后面，
  用户看到首屏时卡片已经是完整的。

### 3.3 3MF 回填移出主线程

- `scan-worker.js` 新增 `withThumbnail` 参数；回填只解 meta，不解缩略图。
- `ScanWorkerPool` 透传该参数，默认 `true` 保持扫描行为不变。
- `Scanner.parseForBackfill(file)`：走同一个 worker，`withThumbnail:false`、`hashEnabled:false`；
  worker 不可用时才退回主线程。
- `backfillWeights` / `backfillFilamentColors` / `backfillSourceUrls` 增加 `options.parse` 注入；
  应用里统一传 `services.scanner.parseForBackfill`。
- 回填延后：重量 8 秒、来源链接 10 秒；颜色仍 1.2 秒（只有 4 条）。

### 3.4 启动日志不再无限增长

`startup.log` 原来只 append。反复跑 capture 后单文件到了 **18GB**，本身就会拖慢机械盘。
现在 `STARTUP_LOG_MAX_BYTES = 4MB`，超过就截断，只保留本次启动的日志。

## 4. 验证

- `node tools/syntax-check.js`：243 个文件，0 语法错误。
- `node tests/run-tests.js`：68 通过 / 0 失败。
- `npm run selftest`：32 个套件全过。
- 隔离数据启动探针（180 张卡片、246 张缩略图）：
  - `boot.reason = ready`，启动总时长约 3.0 秒；
  - `__printshelfBootThumbs = { requested: 30, loaded: 30, ms: 52.2 }`；
  - 首屏 30 张图片 `decoded: 30 / withSrc: 30`，`splashGone: true`；
  - 探针 `ok: true`。
- 截图：`C:\Users\10104\AppData\Local\Temp\ps-startup-preload-final.png`。

## 5. 边界

- 双击后到 `#boot-splash` 出现之前的 Electron 冷启动时间，HTML 层无法消除；
  本次解决的是「动画已经出现、但进入后还卡」这一段。
- 首屏只预热 30 张；后续滚动仍按需懒加载，避免一次读 246 张把机械盘打满。
- 回填仍在后台进行，完成后会触发一次 `lib:changed`，卡片价格/来源链接自然更新；
  不会阻塞首屏。
