# 41 · 卡片底色可调（设置 → 外观）

## 背景

1.3.0 之后用户反馈：主库卡片底色太淡，浅色主题下几乎纯白，和页面背景（`#f5f7fa`）区分不出来；希望「加深」或「给个能自己调的开关」。

根因：`.card` 用的是 `--bg-elev`（浅色 `#ffffff`），分类色在 `motion.css` 里只混 3%（深色 6%），是 2026-11-19 为压制「整屏发粉发灰」刻意压低的结果。

## 方案

新增三个 CSS 变量，纯 CSS 混色，切主题自动生效，无需 JS 重算：

| 变量 | 作用 |
| --- | --- |
| `--card-depth` | 0–100%，由设置项 `ui.cardDepth` 写到 `documentElement` 内联样式 |
| `--card-bg` | `color-mix(in srgb, <深色基准> var(--card-depth), <底色>)`，即卡片背景 |
| `--cat-mix` | 分类色混合强度，跟随 `--card-depth` 线性变化（浅色 `2% + d*0.08`，深色 `3% + d*0.06`） |

浅色基准 `#e1e9f5` 混向 `#ffffff`，深色基准 `#2a3650` 混向 `#121826`（深色下越往右卡片越亮）。

兜底：`var(--card-bg, var(--bg-elev))`，`color-mix` 不支持的内核回退到原样式。

## 改动清单

- `src/core/constants.js`：`DEFAULT_SETTINGS.ui.cardDepth = 60`
- `src/renderer/js/app.js`：`applyCardDepth(v)`，启动时按设置写入 `--card-depth`
- `src/renderer/js/views/settings.js`：外观页新增「卡片底色」滑杆（0–100，步长 5）+ 右侧实时预览色块；`input` 即时预览，`change` 持久化
- `src/renderer/styles/base.css` / `components.css` / `motion.css` / `views.css`：变量定义、`.card` 与 `.card.selected` 背景、4 处分类混色、滑块与预览样式
- `src/renderer/locales/en-US.js`：两条英文词条

## 验收

- `node tools/syntax-check.js`：246 个文件 0 错误
- `npm run test:ui`：静态契约全通过 + 大库性能 7/7
- `node tests/e2e-smoke.js`：30 通过 / 0 失败
- 隔离数据目录 + `--capture` 截图：浅色 35/45/60/100、深色 60；设置页滑块拖到 100 后 `settings.json` 落盘 `ui.cardDepth = 100`

## 说明

默认档从「纯白」改为 60，观感是「明确能看出卡片边界、但不脏」。用户可在设置里 0（回到原纯白）到 100（明显块感）之间任意调。
