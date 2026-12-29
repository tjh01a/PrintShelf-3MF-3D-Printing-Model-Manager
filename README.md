> 简体中文 | [English](README.en.md)

<div align="center">

# PrintShelf · 3MF 模型管理器

**把电脑里散落的 3MF / STL / GLB 模型，变成一个能搜索、能预览、能归组、能直接送进切片软件，还能逛「打印工坊」分享参数与耗材预设的本地工作台。**

[![Release](https://img.shields.io/github/v/release/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager?color=4f46e5&label=Release)](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/total?color=0ea5e9&label=Downloads)](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases)
[![Stars](https://img.shields.io/github/stars/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager?color=f59e0b&label=Stars)](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/stargazers)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6)](#下载安装)
[![Local-First](https://img.shields.io/badge/Data-Local--First-10b981)](#数据放在哪)
[![License](https://img.shields.io/badge/License-MIT-64748b)](LICENSE)

[📥 下载最新版 v1.7.0](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest) · [🌐 打印工坊官网](https://printshelf-dn4.pages.dev) · [✨ 核心亮点](#核心亮点) · [📸 实机截图](#实机截图v170) · [❓ 常见问题](#常见问题)

</div>

![PrintShelf v1.7.0 主界面](docs/screenshots/73-主界面-1.7.0.png)

## 它是干什么的

下载了一堆 `.3mf`、`.stl`、`.glb`，散在下载夹、移动硬盘和桌面里，文件名千奇百怪？
PrintShelf 把它们扫进一个高颜值图库：有缩略图、有分类光晕、有多版本模型归组、有智能搜索，选中就能直接用 **Bambu Studio、OrcaSlicer、快造 Orca、Creality Print** 等切片软件打开。

遇到好用的耗材或切片参数？**右键模型卡片**一键提取为参数卡 / 耗材卡，**长按拖出 3D 卡牌**翻转后拖到顶部即可分享到「打印工坊」云端广场，也可以在 [官网广场](https://printshelf-dn4.pages.dev) 一键通过 `printshelf://` 拉回客户端导入。

机器多起来后，左上角切到 **「3D 打印农场工作台」**：批量无头切片、成品统一归库、按机型分配派单、实时盯住整片机群。

> **本地优先**：索引、缩略图、备注和配置全部保存在本机，原始 3MF / STL / GLB 绝不会被改写。仅可选的「打印工坊 · 云端广场」按需联网。

---

## 核心亮点

| 亮点 | 说明 |
| --- | --- |
| 🧩 **全新「打印工坊」与云端广场** | 内置耗材卡、参数卡（自动提取 3MF 与默认工艺差异项）、标准测试件三类卡片；配独立免费官网（`printshelf-dn4.pages.dev`）与 `printshelf://` 深链一键导入。设置中文/英文/数字「工匠ID」即可上传、点赞/点踩、管理「我的上传」并自助删除。 |
| 🃏 **3D 卡牌拖拽 & 灭霸响指消散** | 长按本地卡片拖出后 360° 丝滑翻转，展示**按 3MF 打印机型号匹配的 SVG 简笔画卡背**与各大厂商徽章；拖到顶部上传到云端，拖到底部触发**灭霸响指灰飞烟灭**像素消散动画（支持 5 秒撤销）。 |
| ⚡ **右键一键提取卡片** | 右键任意 3MF 模型卡片即可「提取为参数卡」或「提取为耗材卡」（多色 3MF 可选具体耗材槽），也能反向把参数卡 / 耗材卡一键注入到库内任意 3MF。 |
| ✨ **分类光晕 & 极简默认卡片** | 左侧色条升级为柔和分类光晕（深浅主题双适配，可在「设置 → 外观」切回旧版色条）；默认隐藏冗余的 `xx MB` / 时间 / `N 盘` 文字，画面更干净清爽。 |
| 🗂️ **按模型归组 & 拖拽合并** | 同一人物/分件的多个版本自动按名称 + 体积相似度归组叠放（`3 个版本` 角标），详情页一键切换历史版本；支持直接拖拽卡片合并归组。 |
| 🎨 **3MF / STL / GLB 全格式本地预览** | 原生支持 `.3mf`、`.stl`、`.glb` 扫描与本地 3D 渲染缩略图；多盘 3MF 悬停分裂预览；目录/盘符自动分组与侧栏自定义隐藏自动补位。 |
| 💰 **耗材库存 & 打印回执账本** | 实测克数自动回填、低库存预警、异常 6 大分类筛选、本周周报统计、自动关联模型与一键扣库存。 |
| 🏭 **设备中心 & 3D 打印农场** | 局域网自动发现拓竹 / 快造 / 创想 / 纵维 / 闪铸 / OctoPrint / Moonraker；实时摄像头、调速/风扇/照明/急停、拓竹发送预设与防误触锁、创想三维自动转换、批量无头切片与机群派单。 |

---

## 实机截图（v1.7.0）

### 主界面 · 深浅双主题

| 浅色主界面 · 分类光晕与极简卡片 | 深色主题 · 柔和发光边框 |
| --- | --- |
| ![主界面](docs/screenshots/73-主界面-1.7.0.png) | ![深色主题](docs/screenshots/74-深色主题-1.7.0.png) |

### 打印工坊 · 3D 卡牌与云端广场

| 打印工坊 · 云端广场与工匠卡片 | 3D 卡牌拖拽翻转卡背 · 拖顶上传 / 拖底消散 |
| --- | --- |
| ![打印工坊](docs/screenshots/75-打印工坊-1.7.0.png) | ![3D卡牌背面](docs/screenshots/85-卡牌背面设计-1.7.0.png) |

### 模型归组 · 快捷提取 · 多版本详情

| 按模型归组 · 自动合并多版本 | 右键快捷菜单 · 一键提取参数卡 / 耗材卡 |
| --- | --- |
| ![模型归组](docs/screenshots/79-模型归组-1.7.0.png) | ![右键提取卡片菜单](docs/screenshots/80-右键提取卡片菜单-1.7.0.png) |

| 模型详情 · 多版本切换与护照信息 | 设置 · 侧栏自定义显示与版本更新 |
| --- | --- |
| ![卡片详情](docs/screenshots/82-卡片详情与成本-1.7.0.png) | ![设置-外观与动效](docs/screenshots/78-设置-外观与动效-1.7.0.png) |

### 成本账本 · 设备控制 · 打印农场

| 打印回执 · 异常分类与周报统计 | 耗材管理 · 库存进度与低量提醒 |
| --- | --- |
| ![打印回执](docs/screenshots/84-打印回执-1.7.0.png) | ![耗材管理](docs/screenshots/83-耗材管理-1.7.0.png) |

| 设备中心 · 多品牌控制面板与安全锁 | 3D 打印农场工作台（Beta） |
| --- | --- |
| ![设备中心](docs/screenshots/76-设备中心-1.7.0.png) | ![农场工作台](docs/screenshots/77-农场工作台-1.7.0.png) |

---

## 更新记录（最近版本）

- **1.7.0 · 打印工坊云端广场、3D 卡牌交互、灭霸消散与全项目安全/性能加固**
  - 新增「打印工坊」模块（耗材卡 / 参数卡 / 标准测试件）、免费 Supabase 云端广场与独立官网（`printshelf-dn4.pages.dev`）、`printshelf://` 深链唤起导入、工匠ID、点赞/点踩、「我的上传」与自助删除。
  - 新增 3D 卡牌长按翻转（按 3MF 型号匹配打印机 SVG 卡背）、拖顶上传、拖底灭霸响指像素消散（5 秒撤销）与柔和分类光晕外观。
  - 新增「按模型归组」与拖拽合并、右键「提取为参数卡 / 耗材卡」；默认隐藏 `xx MB`/时间/`N 盘`（设置可开）。
  - 完成全项目安全、稳定与性能审查加固：修复 `openPaths` 切片直开、多色 3MF 槽位污染、工坊 ID 弹窗死锁、拖拽 Esc 取消、卡背 SVG 描边污染、官网 XSS/HTTP 416、NSIS `HKLM` 协议注册、写队列/损坏救援；Supabase 升级列级权限隔离隐藏 `device_token` 与防匿名刷赞；优化灭霸粒子 256 桶扫描与主网格 O(1) 渲染，移除未用依赖 `delaunator`。
- **1.6.1 · 目录/盘符切换、侧栏自定义显示与稳定性修复**
  - 「我的视图」升级为「目录」，自动按 `C: 盘` / `E: 盘` 分组；设置新增侧栏显示开关，隐藏后自动补位；修复单盘悬停预览、漩涡动效跳变与设置模块多项缺陷。
- **1.6.0 · 多盘悬停预览、GLB 支持、创想三维转换与回执账本升级**
  - 多盘 3MF 悬停分裂预览；原生 `.glb` 扫描与 3D 缩略图；拓竹 3MF 一键转创想三维（默认 SPARKX i7）；6 大打印异常分类与实测克数自动回填。
- **1.5.3 · 飞入同步出图 & 英文界面补全**
- **1.5.2 · 拓竹发送预设（BETA）、防误触锁、U1 远程屏幕与绕过系统代理**
- **1.5.1 · Q 弹详情卡、长按多选与顺滑惯性滚动**
- **1.5.0 · 3D 打印农场工作台（Beta）、开机自启与托盘常驻**

---

## 下载安装

到 [Releases](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest) 下载最新版 **v1.7.0**：

- **安装版**：`3MF-Model-Manager-1.7.0-setup.exe`（双击按向导安装，自动注册 `printshelf://` 协议）。
- **绿色版**：`3MF-Model-Manager-1.7.0-portable.zip`（解压到固定文件夹，双击 `3MF模型管理器.exe`）。

> 发布包无代码签名，首次运行若弹出 Windows SmartScreen 提示，点「更多信息」→「仍要运行」即可。

## 第一次打开

1. **选一个放模型的文件夹**（必做）。推荐专门建一个模型文件夹，不要直接扫整块盘。
2. **开始扫描**。第一次会久一点，之后都是增量更新。
3. **进入模型库**。切片软件、默认耗材、打印机、工匠ID 均为可选配置，不配也能管理本地模型。

首次向导支持右上角 **中 / EN** 切换，切换后整个软件界面同步切换。

## 数据放在哪

默认在程序目录下的 `data/`。安装到 `Program Files` 等只读目录时，会自动回退到用户数据目录。
想备份或换电脑，把整个 `data/` 复制走即可；卸载只删程序本体，`data/` 索引、缩略图和你的原始模型文件一个都不会动。

## 从源码运行

需要 Windows 10/11 + Node.js 20+：

```bash
npm install
npm start
```

跑完整自检：

```bash
npm run selftest && npm run test:ui
```

打包安装包与绿色版：

```bash
npm run setup:rebuild
```

## 和直接用 Windows 文件夹比，差在哪？

| 常见痛点 | Windows 文件夹 | PrintShelf |
| --- | --- | --- |
| 缩略图与格式 | `.3mf`/`.stl`/`.glb` 经常无图或黑框 | 自动抽取/本地 3D 渲染预览 + 多盘悬停分裂预览 |
| 多版本分件 | `v1`、`v2_加厚`、`无支撑` 堆满一屏 | 按模型自动归组叠放，详情一键切版本，支持拖拽合并 |
| 参数与耗材复用 | 每次开旧工程手抄温度/填充 | 右键一键提取参数卡 / 耗材卡，3D 卡牌分享到打印工坊 |
| 成本与回执 | 打印完不知花了多少克/多少钱 | 耗材库存、实测克数回填、异常 6 分类、每周周报 |
| 多机管理 | 来回切多个切片软件和网页 | 局域网统一监控摄像头/控制面板 + 农场批量切片派单 |

## 常见问题

- **会上传我的本地模型文件吗？安全吗？**
  不会。所有索引、缩略图、耗材库存、回执和打印机配置 100% 留在本机 `data/`，原始模型文件绝不被改写。仅当你主动把卡片拖到「打印工坊 · 云端广场」发布时，才会上传该卡片（并经过 3MF 白名单安全体检与图片大小限制）。
- **支持哪些切片软件和打印机？**
  切片软件支持 **Bambu Studio、OrcaSlicer、快造 Orca、Creality Print**（含拓竹 3MF 转创想三维与快造 U1 格式）。打印机支持 **拓竹 Bambu Lab、快造 Snapmaker、创想三维 Creality、纵维立方 Anycubic、闪铸 FlashForge** 以及通用 **Klipper / Moonraker / OctoPrint**。
- **支持哪些模型格式？**
  原生支持 `.3mf`（含多盘与 `.gcode.3mf`）、`.stl`、`.glb` 扫描、预览与分类筛选；`.gcode` 切片文件统一归入「切片模型」。

## 更多文档

- 打印工坊云端部署脚本：[docs/workshop-supabase-schema.sql](docs/workshop-supabase-schema.sql)
- 1.4.0 发布说明：[docs/46-PrintShelf-1.4.0-发布说明.md](docs/46-PrintShelf-1.4.0-发布说明.md)
- 农场工作台、STL 与动效增强：[docs/44-PrintShelf-打印农场工作台与STL及动效增强计划书.md](docs/44-PrintShelf-打印农场工作台与STL及动效增强计划书.md)
- 使用与实现细节：[docs/09-实现说明书.md](docs/09-实现说明书.md)
- 交接与架构约束：[HANDOFF.md](HANDOFF.md)

## 反馈与支持

遇到 bug 或想要新功能，欢迎提交 [GitHub Issue](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/issues)。觉得好用的话，点右上角 **Star** 就是最大的支持！

## License

[MIT](LICENSE)
