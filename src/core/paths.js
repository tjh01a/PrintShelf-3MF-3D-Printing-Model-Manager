'use strict';
/**
 * 本地数据目录解析。所有数据 100% 落在本机，默认位于项目 data/ 下，
 * 便于用户直接查看、复制与备份；测试可通过 PRINTSHELF_DATA_DIR 覆盖。
 */
const path = require('path');
const fs = require('fs');

let _override = null;

function getProjectRoot() {
  // __dirname = <root>/src/core
  return path.resolve(__dirname, '..', '..');
}

function getDataDir() {
  if (_override) return _override;
  if (process.env.PRINTSHELF_DATA_DIR) return path.resolve(process.env.PRINTSHELF_DATA_DIR);
  return path.join(getProjectRoot(), 'data');
}

function setDataDir(dir) {
  _override = dir ? path.resolve(dir) : null;
  if (dir) ensureDirs();
}

function getLibraryPath() { return path.join(getDataDir(), 'library.json'); }
function getSettingsPath() { return path.join(getDataDir(), 'settings.json'); }
function getThumbsDir() { return path.join(getDataDir(), 'thumbs'); }
function getBackupDir() { return path.join(getDataDir(), 'backups'); }
function getLogDir() { return path.join(getDataDir(), 'logs'); }
// 耗材库 / 打印回执：独立文件，用户确认不进现有 library 备份机制（2026-11-16）
function getFilamentsPath() { return path.join(getDataDir(), 'filaments.json'); }
function getFilamentImagesDir() { return path.join(getDataDir(), 'filament-img'); }
// 随程序分发的通用耗材（JSON + 图片），打包时在 resources/app/resources/builtin-filaments/
function getBuiltinFilamentsDir() { return path.join(getProjectRoot(), 'resources', 'builtin-filaments'); }
function getReceiptsPath() { return path.join(getDataDir(), 'receipts.json'); }
// 27 · 切片模型：独立数据与缩略图，绝不混入 library.json / thumbs
function getSlicedPath() { return path.join(getDataDir(), 'sliced.json'); }
function getSlicedThumbsDir() { return path.join(getDataDir(), 'sliced-thumbs'); }
// 创意工坊：独立数据、封面图与测试件 3MF，绝不污染 library.json
function getWorkshopPath() { return path.join(getDataDir(), 'workshop.json'); }
function getWorkshopImagesDir() { return path.join(getDataDir(), 'workshop-img'); }
function getWorkshopFilesDir() { return path.join(getDataDir(), 'workshop-files'); }

function ensureDirs() {
  for (const d of [
    getDataDir(), getThumbsDir(), getBackupDir(), getLogDir(),
    getFilamentImagesDir(), getSlicedThumbsDir(),
    getWorkshopImagesDir(), getWorkshopFilesDir(),
  ]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* 只读环境忽略 */ }
  }
}

module.exports = {
  getProjectRoot, getDataDir, setDataDir, ensureDirs,
  getLibraryPath, getSettingsPath, getThumbsDir, getBackupDir, getLogDir,
  getFilamentsPath, getFilamentImagesDir, getBuiltinFilamentsDir, getReceiptsPath,
  getSlicedPath, getSlicedThumbsDir,
  getWorkshopPath, getWorkshopImagesDir, getWorkshopFilesDir,
};
