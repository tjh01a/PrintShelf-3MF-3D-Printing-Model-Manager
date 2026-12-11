> English | [简体中文](README.md)

# PrintShelf · 3MF Model Manager

**Turn the 3MF / STL files already on your PC into a searchable, visual model library — send them straight to your slicer, and keep a small print farm in order while you're at it.**

Windows 10/11 · Local-first · No account required · Core features work offline · [MIT License](LICENSE)

![PrintShelf main window](docs/screenshots/68-主界面-1.5.1.png)

## What it does

Your `.3mf` and `.stl` files are scattered across Downloads, external drives and the desktop, with names only you can decode.
PrintShelf scans them into one visual library: thumbnails, categories, search, and a one-click hand-off to Bambu Studio, OrcaSlicer, Snapmaker Orca or another slicer.

Once the collection and the printers grow, switch to the **3D Print Farm** workspace from the top-left corner: batch-slice models, keep sliced output in one place, assign jobs per machine and watch the fleet from a single screen.

No upload, no sign-up. The index, thumbnails, notes and settings stay on your machine; original 3MF / STL files are never rewritten.

## What's new lately

- **1.5.1 · Feel**: detail panel opens as a bouncy "Q" card; long-press a card to enter multi-select management (bulk move / bulk delete); site-wide smooth inertial scrolling.
- **1.5.0 · Print Farm workspace (Beta)**: live fleet wall, headless batch slicing, sliced-output library and named slicing presets — one PC driving several Bambu / Snapmaker machines. Plus launch at login, start minimized, and close-to-tray.
- **1.4.0 · Living layout (Beta)**: cards are tiered by 3MF file size and pack into an interlocking mosaic; thumbnails now fill the whole frame (no checkerboard gap); cards fly in from all directions when switching between All / Favorites / Recent / Sliced and when scrolling. Independent switches live in Settings → Appearance.
- **Device Center · real control panel**: besides progress you can now set print speed, fan and chamber light, home / lift axes, hit emergency stop, browse on-board files and start one, drag a file onto a device card, run Klipper macros and exclude objects, save a camera snapshot, and read a small temperature trend chart.

## Screenshots

| Size mosaic + edge-to-edge thumbnails | Dark theme |
| --- | --- |
| ![Main window](docs/screenshots/68-主界面-1.5.1.png) | ![Dark theme](docs/screenshots/69-深色主题-1.5.1.png) |

| 3D Print Farm workspace (Beta) | Device Center control panel |
| --- | --- |
| ![Farm workspace](docs/screenshots/70-农场工作台.png) | ![Device Center](docs/screenshots/71-设备中心控制面板.png) |

![Settings · appearance and motion switches](docs/screenshots/72-设置-外观与动效.png)

## What you get

**Library**

- **See everything at a glance**: `.3mf` plus native `.stl` (3D previews rendered locally), grid / list, size mosaic, fly-in motion, search, filters and sorting.
- **Drag to organize**: drop a card onto a category or tag in the sidebar; keyword-based auto-classification rules with an unmatched reminder.
- **Duplicates and variants stay out of the way**: byte-identical files merge into one record; recolored, scaled or re-exported versions are grouped by geometric fingerprint.
- **Find models faster**: natural-language search ("green box printed last month"), search by image, advanced filters by filament / plate count / size / print state — and a search box inside Settings.
- **Damaged files have a home**: retry parsing, attempt a repair, quarantine, or send to the Recycle Bin instead of leaving a dead placeholder.
- **Costs add up**: grams, plate count, colour share and cost on the detail panel; filament inventory and receipts that deduct stock automatically.

**Slicing and printing**

- **Open in your slicer**: configure Bambu Studio, OrcaSlicer or Snapmaker Orca and open a model right from its card, with per-format defaults.
- **Sliced models library**: `.gcode` / `.gcode.3mf` stay under "Sliced Models" with slicer, plate count, grams and estimated time; hover to list only compatible printers and upload + start in one click.
- **Print Farm workspace (Beta)**: extract machine + filament + process settings from an already-sliced G-code into a named preset; pick models and copies, choose "one plate per model" or "arrange several on one plate", and batch-slice headlessly. Output lands in the Sliced Output tab, where you multi-select and assign to matching machines; idle printers start immediately, busy ones queue, and the next plate starts after you confirm the bed is clear.
- **Print receipts**: status, time, material, cost and temperature history; filter receipts by success / failure.

**Devices**

- **LAN Device Center**: auto-discover Bambu, Snapmaker, Anycubic, Creality, FlashForge, OctoPrint and Moonraker; live camera, four-toolhead / AMS temperatures, progress and remaining time.
- **Controls that actually control**: speed, fan, light, home / lift, emergency stop, on-board file browser and start, drag-and-drop file sending, Klipper macros and object exclusion, camera snapshot.
- **Always-on monitor bar**: printing machines stay pinned at the top of the main window.
- **Optional extras**: model health check / optimization and Bambu-to-Snapmaker U1 3MF conversion, all local.

**Other**

- **Autostart / tray**: launch at login, start minimized to tray, keep running when the window is closed.
- **In-app updates**: check, download and install from Settings → About, then reopen automatically. Uninstalling removes only the program; the `data/` folder and your original model files are left untouched.
- **Chinese / English UI**: switch in the onboarding wizard or Settings; the whole app follows.

## Download

Get the latest build (**v1.5.1**) from [Releases](https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/latest):

- **Installer**: `3MF-Model-Manager-1.5.1-setup.exe` — run it and follow the wizard.
- **Portable**: `3MF-Model-Manager-1.5.1-portable.zip` — unzip to a permanent folder and run `3MF模型管理器.exe`.

> Release asset names are ASCII for GitHub compatibility. The app name, window title and shortcut remain Chinese.

## First launch

1. **Choose a folder containing your model files** (required). A dedicated model folder is recommended; avoid scanning a whole drive.
2. **Start scanning**. The first scan takes longer; later scans are incremental.
3. **Enter the library**. Slicer, default filament and printers are optional; you can configure them later.

The onboarding wizard has a **中 / EN** switch in the top-right corner. Choosing English makes the rest of the wizard and the whole app English; after the reload it resumes on the same step.

## Where your data lives

By default: `data/` next to the app. If installed in a read-only location such as `Program Files`, it falls back to the user data directory.
To back up or move to another PC, copy the whole `data/` folder. Uninstalling removes only the program itself; the index, thumbnails in `data/`, and your original model files are left untouched.

## Run from source

Windows 10/11 + Node.js 20+:

```bash
npm install
npm start
```

Full self-test:

```bash
npm run selftest
```

Build:

```bash
npm run setup:rebuild
```

## More

- 1.4.0 release notes: [docs/46-PrintShelf-1.4.0-发布说明.md](docs/46-PrintShelf-1.4.0-发布说明.md)
- Thumbnail fill and global fly-in: [docs/45-PrintShelf-缩略图占满与全局飞入实现说明.md](docs/45-PrintShelf-缩略图占满与全局飞入实现说明.md)
- Print Farm, STL and motion design: [docs/44-PrintShelf-打印农场工作台与STL及动效增强计划书.md](docs/44-PrintShelf-打印农场工作台与STL及动效增强计划书.md)
- Size mosaic and fly-in: [docs/42-PrintShelf-卡片大小拼贴与飞入动画计划书.md](docs/42-PrintShelf-卡片大小拼贴与飞入动画计划书.md) · [docs/43-implementation](docs/43-PrintShelf-卡片大小拼贴与飞入动画实现说明.md)
- Implementation guide: [docs/09-实现说明书.md](docs/09-实现说明书.md)
- First launch and distribution: [docs/16-首次启动向导与分发.md](docs/16-首次启动向导与分发.md)
- i18n and English release plan: [docs/21-国际化与英文发布计划书.md](docs/21-国际化与英文发布计划书.md)
- Handoff and architecture rules: [HANDOFF.md](HANDOFF.md)

## License

[MIT](LICENSE)
