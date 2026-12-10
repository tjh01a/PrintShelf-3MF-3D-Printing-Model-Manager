# 46 · PrintShelf 1.4.0 发布说明（STL 原生识别、G-code 一键打印、拼贴与灵动动效）

> 版本：1.3.0 → 1.4.0
> 依据：`docs/41`（卡片底色）、`docs/42`–`43`（大小拼贴与飞入）、`docs/44`（STL / 一键打印 / Motion 2.0 计划书）、`docs/45`（缩略图占满与全局飞入）

## 一、这个版本做了什么

### 1. STL 原生识别与纯 Node 3D 缩略图
- 新增 `src/core/modelstl.js` 与 `src/core/stl-thumb.js`：纯 Node 解析 Binary / ASCII STL（按 `84 + triCount * 50` 精确识别，规避 `solid` 开头误判），在后台 `scan-worker` 线程光栅化生成 320×240 透明底 PNG 缩略图。
- 扫描、文件监听、`thumbs.js`、拖拽导入全链路放行 `.stl`（设置 → 扫描新增「同时扫描 STL 模型文件」，默认开启）。
- `shapeprint.js` 扩展支持 STL 网格，实现 **STL ↔ 3MF 跨格式同款变体识别**；用切片软件打开 `.stl` 自动跳过 U1 的 3MF 转换链直接交付；卡片显示 `STL` 徽标，详情页展示面数 / 包围盒尺寸 / 估算体积，筛选与自然语言搜索支持按 `3MF / STL` 过滤。

### 2. G-code / `.gcode.3mf` 悬停一键发打印机打印
- 新增 `src/renderer/js/components/quickprint.js`：在「切片模型」卡片快捷条鼠标悬停（或点击）即可弹出匹配的打印机清单，**自动过滤机型不匹配的设备**（拓竹切片只列拓竹机，快造切片只列快造/Moonraker 机），实时显示运行状态、喷头/热床温度，支持多盘选盘与防误触确认。
- 后端加固：拓竹适配器支持动态 `plateIndex`、文件 MD5、纯 `.gcode` 指令与复用常驻局域网 MQTT 长连接；快造 / Moonraker 发送 `.gcode.3mf` 时自动抽取目标盘 `.gcode` 上传开打并清理临时文件。

### 3. 卡片大小拼贴（Beta）、卡片底色与连续飞入动画
- 卡片底色深浅支持 0–100 可调（设置 → 外观，默认 60）。
- 模型库网格支持按文件大小或分盘数自动四档拼贴（`sizeMosaic`，默认关闭），并加入 `data-mosaic-cols` 列数自适配防横向溢出。
- 卡片飞入动画独立于拼贴主开关（`sizeMosaicFly`，默认开启），新增 `observeScrollFly()` 连续入视飞入：进入模型库四入口及往下滚动加载的每一行卡片均持续丝滑飞入。

### 4. 简约灵动动效系统（Motion 2.0）与交互修复
- 新增物理缓动令牌 `--ease-spring` / `--ease-out-expo` / `--ease-snap`；新增网格缩略图呼吸微缩放与顶边玻璃微光、侧栏激活单紫条丝滑滑动、收藏/状态/批量计数微弹簧、方向感知悬停菜单、详情/筛选/批量条指数滑入、打印中状态灯低频呼吸。
- 修复侧栏切换双紫条重影、切片扫描切视图后进度条卡「扫描完成 0%」、以及切换经典自绘图标后「切片模型」图标（`i-slice`）消失的问题。

## 二、验收

| 套件 | 结果 |
| --- | --- |
| 语法检查（265 文件） | 0 错误 |
| `npm run selftest`（34 个套件含 STL 9/9、一键打印 5/5、拼贴 22/22） | 全绿 |
| IPC 契约校验 | 184 方法 / 26 事件一致 |
| `npm run test:ui`（UI 静态契约 + 大库性能） | 51 / 51、7 / 7 |
| 打包版冒烟自检（`--smoke --smoke-allow-empty`） | `ok: true`、`ipcHandlers: 184` |

## 三、产物

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| `3MF-Model-Manager-1.4.0-setup.exe` | 76.7 MB（80,418,517 B） | `3D52418167C5B31D3088DAB16CAEFF6F30FF3591CF73604398246F983819F347` |
| `3MF-Model-Manager-1.4.0-portable.zip` | 105.4 MB（110,543,256 B） | `57E3A48D2478D6BDDA7BFB8F31D7C85AB386B1AC128EE68DB9C7BD05A8FB3A5D` |

## 四、发布记录

- 日期：2026-12-10
- 标签：`v1.4.0`
- 仓库：https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager
