> English | [简体中文](README.md)

<div align="center">

# PrintShelf · 3MF Model Manager

**Turn the 3MF / STL / GLB files scattered on your PC into a searchable, grouped, glowing visual library — share filament & process presets in the Print Workshop, hand off straight to your slicer, and run a small print farm.**

[![Release](https://img.shields.io/github/v/release/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager?color=4f46e5&label=Release)](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/total?color=0ea5e9&label=Downloads)](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases)
[![Stars](https://img.shields.io/github/stars/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager?color=f59e0b&label=Stars)](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/stargazers)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6)](#download)
[![Local-First](https://img.shields.io/badge/Data-Local--First-10b981)](#where-your-data-lives)
[![License](https://img.shields.io/badge/License-MIT-64748b)](LICENSE)

[📥 Download v1.7.0](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest) · [🌐 Print Workshop Web](https://printshelf-dn4.pages.dev) · [✨ Highlights](#highlights) · [📸 Screenshots](#screenshots-v170) · [❓ FAQ](#faq)

</div>

![PrintShelf v1.7.0 main window](docs/screenshots/73-主界面-1.7.0.png)

## What it does

Your `.3mf`, `.stl` and `.glb` files live in Downloads, external drives and the desktop under cryptic names.
PrintShelf scans them into one visual library with glowing category halos, multi-version model grouping, instant search, and one-click hand-off to **Bambu Studio, OrcaSlicer, Snapmaker Orca or Creality Print**.

Found a dialed-in filament or print profile? **Right-click any 3MF card** to extract a Preset or Filament card, **long-press & drag to flip it in 3D** and publish to the **Print Workshop** cloud plaza — or grab community cards from the [web showcase](https://printshelf-dn4.pages.dev) via `printshelf://`.

Once the printers pile up, switch to the **3D Print Farm** workspace from the top-left corner for headless batch slicing, fleet monitoring and job assignment.

> **Local-first**: your library index, thumbnails, notes and settings stay on your PC; original 3MF / STL / GLB files are never modified. Only the optional **Print Workshop** cloud plaza connects to the internet.

---

## Highlights

| Feature | Description |
| --- | --- |
| 🧩 **Print Workshop & Cloud Plaza** | Filament, Preset (auto-diffed from 3MF), and Benchmark cards backed by a free Supabase cloud plaza and standalone website (`printshelf-dn4.pages.dev`) with `printshelf://` deep-link import. Claim a Maker ID (CN/EN/digits) to upload, upvote/downvote, manage My Uploads and delete your own cards. |
| 🃏 **3D Card Drag & Thanos Snap FX** | Long-press any local card to flip 360° and reveal its **printer-specific SVG card back** & brand stamps. Drag up to publish, or drag down for a pixel **Thanos Snap disintegration** with 5-second undo. |
| ⚡ **Right-Click Quick Extract** | Right-click any 3MF card to extract a **Preset Card** or **Filament Card** (choose slot on multi-color 3MFs), and inject cards back into any 3MF in your library. |
| ✨ **Category Glow & Cleaner Cards** | Soft glowing category borders replace the left stripe by default (switchable in Settings → Appearance). File size / timestamp / plate count labels default to hidden for a cleaner wall. |
| 🗂️ **Model Grouping & Drag-Merge** | Groups multi-version exports by name & file size similarity (`3 versions` badge), switch versions in the detail panel, and drag cards together to merge groups. |
| 🎨 **3MF / STL / GLB Local Previews** | Native `.3mf`, `.stl` and `.glb` scanning with offline 3D thumbnail rendering, multi-plate hover split preview, drive/folder grouping and customizable sidebar visibility. |
| 💰 **Filament Stock & Print Receipts** | Auto-backfilled measured grams, low-stock alerts, 6-category failure filters, weekly report and automatic stock deduction. |
| 🏭 **Device Center & 3D Print Farm** | Auto-discovers Bambu / Snapmaker / Creality / Anycubic / FlashForge / OctoPrint / Moonraker; live camera, speed/fan/light/E-stop, Bambu send presets & safety lock, Creality conversion, batch slicing and fleet dispatch. |

---

## Screenshots (v1.7.0)

### Main Library · Light & Dark Themes

| Light theme · Category halos & clean cards | Dark theme · Glowing borders |
| --- | --- |
| ![Main window](docs/screenshots/73-主界面-1.7.0.png) | ![Dark theme](docs/screenshots/74-深色主题-1.7.0.png) |

### Print Workshop · 3D Card & Cloud Plaza

| Print Workshop · Cloud plaza & cards | 3D card flip back · Drop up to upload / down to delete |
| --- | --- |
| ![Print Workshop](docs/screenshots/75-打印工坊-1.7.0.png) | ![3D Card Back](docs/screenshots/85-卡牌背面设计-1.7.0.png) |

### Grouping · Quick Extract · Details & Settings

| Model grouping · Stacked multi-versions | Context menu · Extract Preset / Filament card |
| --- | --- |
| ![Model grouping](docs/screenshots/79-模型归组-1.7.0.png) | ![Context menu](docs/screenshots/80-右键提取卡片菜单-1.7.0.png) |

| Detail panel · Version switcher & passport | Settings · Sidebar visibility & updater |
| --- | --- |
| ![Detail panel](docs/screenshots/82-卡片详情与成本-1.7.0.png) | ![Settings](docs/screenshots/78-设置-外观与动效-1.7.0.png) |

### Receipts · Filaments · Devices & Farm

| Print receipts · Failure filters & weekly report | Filament inventory · Low-stock alerts |
| --- | --- |
| ![Print receipts](docs/screenshots/84-打印回执-1.7.0.png) | ![Filament inventory](docs/screenshots/83-耗材管理-1.7.0.png) |

| Device Center · Multi-brand control panel | 3D Print Farm workspace (Beta) |
| --- | --- |
| ![Device Center](docs/screenshots/76-设备中心-1.7.0.png) | ![Farm workspace](docs/screenshots/77-农场工作台-1.7.0.png) |

---

## What's new lately

- **1.7.0 · Print Workshop, 3D Card Drag, Thanos Snap FX & Full Audit Hardening** — Print Workshop module, Supabase cloud plaza + website (`printshelf-dn4.pages.dev`), `printshelf://` deep links, Maker ID, 3D printer-specific SVG card back, Thanos Snap disintegration with undo, category glow, model grouping, right-click quick extract, column-level Supabase security (hiding `device_token`), write-queue & corrupt-JSON recovery, and rendering performance upgrades.
- **1.6.1 · Folders/drive switcher, sidebar visibility & settings audit fixes.**
- **1.6.0 · Multi-plate hover split preview, native GLB support, Creality conversion & receipts upgrade.**
- **1.5.3 · Sync thumbnail preload before card fly-in & complete English localization.**
- **1.5.2 · Bambu send presets (BETA), safety lock, U1 remote screen & proxy bypass.**
- **1.5.1 · Bouncy detail card, long-press multi-select & smooth inertial scrolling.**
- **1.5.0 · 3D Print Farm workspace (Beta), autostart & close-to-tray.**

---

## Download

Get the latest build (**v1.7.0**) from [Releases](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest):

- **Installer**: `3MF-Model-Manager-1.7.0-setup.exe` — run it and follow the wizard (registers `printshelf://` protocol).
- **Portable**: `3MF-Model-Manager-1.7.0-portable.zip` — unzip to a permanent folder and run `3MF模型管理器.exe`.

> Builds are unsigned; if Windows SmartScreen appears on first launch, click **More info → Run anyway**.

## First launch

1. **Choose a folder containing your model files** (required). A dedicated model folder is recommended; avoid scanning an entire drive.
2. **Start scanning**. Later scans are incremental.
3. **Enter the library**. Slicer, default filament, printers and Maker ID are all optional.

Use the **中 / EN** switch in the top-right corner of the onboarding wizard or Settings to toggle Chinese / English.

## Where your data lives

By default: `data/` next to the app (or user data directory if installed read-only such as `Program Files`).
Copy `data/` to back up or migrate; uninstalling never touches `data/` or your original model files.

## Run from source

Requires Windows 10/11 + Node.js 20+:

```bash
npm install
npm start
npm run selftest && npm run test:ui
npm run setup:rebuild
```

## Why PrintShelf vs File Explorer?

| Pain point | File Explorer | PrintShelf |
| --- | --- | --- |
| Thumbnails | `.3mf`/`.stl`/`.glb` often blank | Offline 3D rendering + multi-plate hover split preview |
| Multi-version exports | `v1`, `v2_thick`, `no_support` clutter | Auto-grouped into stacked cards with instant version switcher |
| Reusing presets | Copying temps/infill from old projects | Right-click to extract Preset / Filament cards & share in 3D |
| Cost & print logs | No idea what each print cost | Filament inventory, measured grams, failure tags & weekly report |
| Multi-printer workflow | Juggling slicers and browser tabs | Unified LAN control panel, live camera & batch-slice farm |

## FAQ

- **Are my local model files ever uploaded?** No. Everything lives in local `data/` and original files are never modified. Only cards you actively publish to the optional Print Workshop plaza go online (with 3MF allowlist checks and image size limits).
- **Which slicers and printers are supported?** **Bambu Studio, OrcaSlicer, Snapmaker Orca, Creality Print** (incl. Bambu-to-Creality/U1 conversion). Printers: **Bambu Lab, Snapmaker, Creality, Anycubic, FlashForge**, plus **Klipper / Moonraker / OctoPrint**.
- **Which formats are supported?** Native `.3mf` (multi-plate & `.gcode.3mf`), `.stl`, `.glb` and `.gcode`.

## Feedback & Support

Found a bug or have an idea? Open a [GitHub Issue](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/issues). If PrintShelf helps your prints, a **Star** goes a long way!

## License

[MIT](LICENSE)
