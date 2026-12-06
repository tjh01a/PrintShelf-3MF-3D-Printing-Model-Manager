# PrintShelf 分盘数与颜色占比显示

> 2026-12-06 实现。目标：卡片和耗材色板浮层能看出作者在 3MF 里分了几盘，以及各颜色的大致占比。

## 1. 3MF 里到底有什么

以本机 `Gallantmon-P1S.3mf`（约 58.4 MiB）为例：

| 条目 | 内容 | 用途 |
| --- | --- | --- |
| `Metadata/model_settings.config` | 10 个 `<plate>`，`plater_id` 1–10 | 作者分盘数 |
| `Metadata/filament_sequence.json` | `plate_1` … `plate_10` 共 10 个键 | 分盘数、换色序列 |
| `Metadata/slice_info.config` | 只有 `<header>`，没有 `<plate>` | 没有逐盘重量/逐色克数 |
| `Metadata/model_settings.config` 的 `face_count` | 各零件三角面数 | 无克数时估算颜色占比 |

结论：**这个文件能明确读到作者分了 10 盘**。但它没有被切片保存过，所以没有逐色克数；颜色占比只能按三角面估算。

本机实测面数：

| 颜色 | 类型 | 三角面 | 占比 |
| --- | --- | ---: | ---: |
| `#C8C8C8` | PLA | 2,125,654 | 约 49.5% |
| `#F4A925` | PLA | 1,215,624 | 约 28.3% |
| `#000000` | PETG | 516,820 | 约 12.0% |
| `#D02727` | PLA | 427,526 | 约 10.0% |
| `#FFFFFF` | PLA | 4,596 | 约 0.1% |

## 2. 盘数解析规则

`src/core/model3mf.js` 从四个来源收集盘数，取最大值（不是相加）：

1. `Metadata/model_settings.config` 的 `<plate>` 数量 / 唯一 `plater_id`；
2. `Metadata/slice_info.config` 的 `<plate>` 数量；
3. `Metadata/filament_sequence.json` 的 `plate_N` 键数量；
4. 兜底：`Metadata/plate_N.png`、`plate_no_light_N.png`、`plate_N.json`、`plate_N.gcode` 的最大编号。

没有 `plate` 但有 `<build>` 的普通 3MF 仍按 1 盘处理；完全没有盘信息时 `plateCount=0`，界面不猜。

## 3. 界面

- 卡片元信息：多盘模型在「大小 · 时间」后补「`N 盘`」，单盘不占位置。
- 耗材色板：
  - 每个色点自带 `title`，悬停显示「类型 · 色号 · 占比」；
  - 整组色板悬停浮层底部显示「需打印盘数」；
  - 有逐色克数时按克数算，没有时按三角面估算并明确标注「按三角面估算」；
  - 1 盘显示「单盘」，0/未知不显示。
- 1.2.7 及更早扫描的旧记录没有新的盘数字段，需要重新扫描或重新导入一次；新导入会直接解析。

## 4. 验证

- 单测新增 6 条：5 条盘数解析 + 1 条「卡片投影必须保留 `plateCount` / `filamentFaceCounts`」。
  只改 `grid.js` 不够：普通视图走 `Library.query({project:'card'})`，`CARD_META_FIELDS`
  没带这些字段时，卡片拿到的 `meta` 里没有盘数和面数，界面就会显示「暂无数据」。
- 全量 `npm run selftest`：通过。
- UI 探针（隔离数据目录，仅内存注入）：卡片显示 `10 盘`，浮层显示 `需打印盘数 10 盘`，5 个颜色均显示百分比。
