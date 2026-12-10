'use strict';
/**
 * 27 · 切片模型存储（独立于 library.json）
 *
 * 这一层只解决“存放、索引、搜索、统计”：
 *   · 数据文件 data/sliced.json；
 *   · 缩略图 data/sliced-thumbs；
 *   · 每个 .gcode / .gcode.3mf 一条记录，多盘信息放 plates[]；
 *   · 不复制源文件，remove() 只删索引，绝不删除用户的 G-code。
 *
 * 纯 Node，禁止 require('electron')。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');

const paths = require('./paths');
const U = require('./utils');
const { IGNORE_DIRS } = require('./constants');
const sliced3mf = require('./sliced3mf');

const SCHEMA_VERSION = 1;
const MAX_SCAN_DEPTH = 12;
const SCAN_CONCURRENCY = 2;

function emptyData() {
  return { schemaVersion: SCHEMA_VERSION, folders: [], items: {}, updatedAt: 0 };
}

function atomicWrite(target, data) {
  const tmp = target + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  return fsp.writeFile(tmp, data)
    .then(() => fsp.rename(tmp, target))
    .catch(async (e) => {
      if (e && (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES')) {
        try { await fsp.unlink(target); } catch (_) { /* 目标不存在 */ }
        await fsp.rename(tmp, target);
        return;
      }
      try { await fsp.unlink(tmp); } catch (_) { /* 清理 */ }
      throw e;
    });
}

function corruptName(file) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return file + '.corrupt-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
    + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
    + '-' + String(d.getMilliseconds()).padStart(3, '0');
}

function idFor(file) {
  return 'slc_' + U.sha1(U.pathKey(file)).slice(0, 20);
}

function thumbExt(thumbnail) {
  const ext = path.extname(String((thumbnail && thumbnail.entry) || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return '.jpg';
  return '.png';
}

function isUnder(p, root) {
  const a = U.pathKey(p);
  const b = U.pathKey(root);
  if (!a || !b) return false;
  if (a === b) return true;
  const prefix = b.endsWith(path.sep) ? b : b + path.sep;
  return a.startsWith(prefix);
}

function normalizeFolder(f) {
  if (!f || typeof f !== 'object' || !f.path) return null;
  const p = U.normalizePath(f.path);
  if (!p) return null;
  return {
    id: String(f.id || ('sfl_' + U.sha1(U.pathKey(p)).slice(0, 14))),
    path: p,
    enabled: f.enabled !== false,
    recursive: f.recursive !== false,
    addedAt: Number(f.addedAt) || Date.now(),
    lastScanAt: Number(f.lastScanAt) || null,
  };
}

function normalizeItem(id, rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (!rec.path || typeof rec.path !== 'string') return null;
  const out = { ...rec };
  out.id = String(rec.id || id || idFor(rec.path));
  out.path = U.normalizePath(rec.path);
  out.fileName = String(rec.fileName || path.basename(out.path));
  out.title = String(rec.title || out.fileName.replace(/\.gcode\.3mf$/i, '').replace(/\.gcode$/i, ''));
  out.size = Math.max(0, Number(rec.size) || 0);
  out.mtimeMs = Math.max(0, Number(rec.mtimeMs) || 0);
  out.createdAt = Number(rec.createdAt) || Date.now();
  out.updatedAt = Number(rec.updatedAt) || out.createdAt;
  out.status = ['ready', 'error', 'missing'].includes(rec.status) ? rec.status : 'ready';
  out.plateCount = Math.max(1, Number(rec.plateCount) || 1);
  out.plates = Array.isArray(rec.plates) ? rec.plates : [];
  out.filamentColors = Array.isArray(rec.filamentColors) ? rec.filamentColors : [];
  out.filamentTypes = Array.isArray(rec.filamentTypes) ? rec.filamentTypes : [];
  return out;
}

function normalizeData(raw) {
  const d = emptyData();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
  d.schemaVersion = Math.max(SCHEMA_VERSION, Number(raw.schemaVersion) || 0);
  d.folders = (Array.isArray(raw.folders) ? raw.folders : []).map(normalizeFolder).filter(Boolean);
  const items = raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : {};
  for (const [id, rec] of Object.entries(items)) {
    const n = normalizeItem(id, rec);
    if (n) d.items[n.id] = n;
  }
  d.updatedAt = Number(raw.updatedAt) || 0;
  return d;
}

function sortValue(rec, field) {
  switch (field) {
    case 'name': return String(rec.title || rec.fileName || '').toLowerCase();
    case 'size': return Number(rec.size) || 0;
    case 'mtime':
    case 'mtimeMs': return Number(rec.mtimeMs) || 0;
    case 'plates': return Number(rec.plateCount) || 0;
    case 'weightG': return Number(rec.weightG) || 0;
    case 'predictionSec': return Number(rec.predictionSec) || 0;
    case 'createdAt':
    default: return Number(rec.createdAt) || 0;
  }
}

function publicItem(rec) {
  // 列表接口不返回 plates 明细：卡片只需要盘数；详情/发送时再走 slicedGet。
  const { plates, ...rest } = rec;
  return { ...rest, platesCount: Array.isArray(plates) ? plates.length : 0 };
}

class SlicedService extends EventEmitter {
  constructor({ file = null, thumbDir = null, concurrency = SCAN_CONCURRENCY } = {}) {
    super();
    this._filePath = file ? path.resolve(String(file)) : null;
    this._thumbDirPath = thumbDir ? path.resolve(String(thumbDir)) : null;
    this._concurrency = Math.max(1, Math.min(4, Number(concurrency) || SCAN_CONCURRENCY));
    this._data = emptyData();
    this._queue = Promise.resolve();
    this._scanning = false;
    this._progress = { running: false, phase: 'idle', current: 0, total: 0, percent: 0, message: '' };
    this.recovery = null;
  }

  _file() { return this._filePath || paths.getSlicedPath(); }
  _thumbDir() { return this._thumbDirPath || paths.getSlicedThumbsDir(); }

  async init() {
    const thumbDir = this._thumbDir();
    try { await fsp.mkdir(thumbDir, { recursive: true }); } catch (_) { /* 只读环境 */ }
    const file = this._file();
    let raw;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        this.recovery = { kind: 'missing', file };
        this._data = emptyData();
        await this._save();
        return this;
      }
      this.recovery = { kind: 'unreadable', file, code: (e && e.code) || 'EUNKNOWN' };
      throw new Error('切片模型数据文件无法读取（可能被其它程序占用）：' + file);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (_) {
      const backup = corruptName(file);
      try { await fsp.copyFile(file, backup); }
      catch (e) { throw new Error('切片模型数据文件损坏，且无法备份：' + file); }
      this.recovery = { kind: 'corrupt', file, backup };
      this._data = emptyData();
      await this._save();
      return this;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || !parsed.items || typeof parsed.items !== 'object' || Array.isArray(parsed.items)
      || !Array.isArray(parsed.folders)) {
      const backup = corruptName(file);
      try { await fsp.copyFile(file, backup); }
      catch (e) { throw new Error('切片模型数据文件结构无效，且无法备份：' + file); }
      this.recovery = { kind: 'invalid-structure', file, backup };
      this._data = emptyData();
      await this._save();
      return this;
    }
    this._data = normalizeData(parsed);
    return this;
  }

  async _save() {
    this._data.updatedAt = Date.now();
    const payload = JSON.stringify(this._data, null, 2);
    const run = this._queue.then(() => atomicWrite(this._file(), payload));
    this._queue = run.catch(() => { /* 让后续写入仍能继续；错误由调用方处理 */ });
    return run;
  }

  async flush() { await this._queue; }

  folders() {
    return this._data.folders.map((f) => ({ ...f }));
  }

  async addFolder(dir) {
    const p = U.normalizePath(dir);
    let stat;
    try { stat = await fsp.stat(p); } catch (_) { stat = null; }
    if (!stat || !stat.isDirectory()) throw new Error('目录不存在或不是文件夹：' + p);
    const existed = this._data.folders.find((f) => U.pathKey(f.path) === U.pathKey(p));
    if (existed) return { ...existed, existed: true };
    const folder = {
      id: 'sfl_' + crypto.randomBytes(5).toString('hex'),
      path: p,
      enabled: true,
      recursive: true,
      addedAt: Date.now(),
      lastScanAt: null,
    };
    this._data.folders.push(folder);
    await this._save();
    this.emit('changed', { reason: 'folder-add', stats: this.stats() });
    return { ...folder, existed: false };
  }

  async removeFolder(id) {
    const folder = this._data.folders.find((f) => String(f.id) === String(id));
    if (!folder) throw new Error('找不到该切片目录');
    const removedIds = [];
    for (const [key, rec] of Object.entries(this._data.items)) {
      if (String(rec.folderId || '') === String(folder.id) || isUnder(rec.path, folder.path)) {
        removedIds.push(key);
        await this._deleteThumb(rec.thumbnail);
        delete this._data.items[key];
      }
    }
    this._data.folders = this._data.folders.filter((f) => String(f.id) !== String(folder.id));
    await this._save();
    this.emit('changed', { reason: 'folder-remove', stats: this.stats() });
    return { folder, removed: removedIds.length };
  }

  get(id) {
    const rec = this._data.items[String(id)];
    return rec ? JSON.parse(JSON.stringify(rec)) : null;
  }

  list({ keyword = '', sortBy = 'createdAt', sortDir = 'desc' } = {}) {
    const kw = String(keyword || '').trim().toLowerCase();
    let items = Object.values(this._data.items);
    if (kw) {
      items = items.filter((rec) => {
        const hay = [
          rec.fileName, rec.title, rec.printerModel, rec.printerModelId,
          rec.slicer, rec.slicerName,
          ...(rec.filamentTypes || []), ...(rec.filamentColors || []),
          ...((rec.plates || []).map((p) => p.gcodeEntry || '')),
        ].join('\n').toLowerCase();
        return hay.includes(kw);
      });
    }
    const dir = String(sortDir).toLowerCase() === 'asc' ? 1 : -1;
    const field = String(sortBy || 'createdAt');
    items.sort((a, b) => {
      const av = sortValue(a, field);
      const bv = sortValue(b, field);
      if (av === bv) return String(a.fileName || '').localeCompare(String(b.fileName || '')) * dir;
      return (av > bv ? 1 : -1) * dir;
    });
    return {
      items: items.map(publicItem),
      total: items.length,
      allTotal: Object.keys(this._data.items).length,
      stats: this.stats(),
      folders: this.folders(),
    };
  }

  stats() {
    const all = Object.values(this._data.items);
    let totalSize = 0;
    let totalGcodeSize = 0;
    let totalPlates = 0;
    let totalWeightG = 0;
    let totalPredictionSec = 0;
    let ready = 0;
    let error = 0;
    let missing = 0;
    const printers = new Set();
    for (const rec of all) {
      totalSize += Number(rec.size) || 0;
      if (rec.status === 'ready') ready++;
      else if (rec.status === 'missing') missing++;
      else error++;
      if (rec.printerModel) printers.add(String(rec.printerModel));
      else {
        for (const p of rec.plates || []) {
          if (p.printerModelId) printers.add(String(p.printerModelId));
        }
      }
      if (Number(rec.plateCount) > 0) totalPlates += Number(rec.plateCount);
      if (Number(rec.weightG) > 0) totalWeightG += Number(rec.weightG);
      if (Number(rec.predictionSec) > 0) totalPredictionSec += Number(rec.predictionSec);
      for (const p of rec.plates || []) {
        totalGcodeSize += Number(p.gcodeSize) || 0;
      }
    }
    return {
      total: all.length,
      ready,
      error,
      missing,
      totalSize,
      totalGcodeSize,
      totalPlates,
      totalWeightG: Math.round(totalWeightG * 100) / 100,
      totalPredictionSec,
      printers: Array.from(printers),
      folders: this._data.folders.length,
      updatedAt: this._data.updatedAt,
    };
  }

  scanStatus() {
    return { ...this._progress, running: !!this._scanning };
  }

  _emitProgress(patch) {
    this._progress = { ...this._progress, ...patch };
    const total = Number(this._progress.total) || 0;
    const current = Number(this._progress.current) || 0;
    this._progress.percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
    this.emit('progress', { ...this._progress });
  }

  async scan({ folderIds = null, force = false } = {}) {
    if (this._scanning) return { started: false, reason: '正在扫描切片目录，请稍候' };
    this._scanning = true;
    const startedAt = Date.now();
    this._emitProgress({
      running: true, phase: 'walk', current: 0, total: 0, percent: 0, message: '正在查找切片文件…',
    });

    let folders = this._data.folders.filter((f) => f && f.enabled !== false);
    if (Array.isArray(folderIds) && folderIds.length) {
      const ids = new Set(folderIds.map(String));
      folders = folders.filter((f) => ids.has(String(f.id)));
    }

    const report = {
      started: true, added: 0, updated: 0, unchanged: 0, missing: 0, failed: 0,
      total: 0, duration: 0,
    };
    const seen = new Set();
    const tasks = [];
    try {
      for (const folder of folders) {
        const files = [];
        await this._walk(folder, folder.path, files, 0);
        for (const file of files) {
          if (!seen.has(U.pathKey(file))) {
            seen.add(U.pathKey(file));
            tasks.push({ folder, file });
          }
        }
      }
      report.total = tasks.length;
      this._emitProgress({
        phase: 'parse', total: tasks.length, current: 0, message: tasks.length ? '正在解析切片文件…' : '没有找到切片文件',
      });

      let cursor = 0;
      const worker = async () => {
        while (true) {
          const i = cursor++;
          if (i >= tasks.length) return;
          const { folder, file } = tasks[i];
          try {
            const result = await this._scanOne(folder, file, !!force);
            if (result === 'added') report.added++;
            else if (result === 'updated') report.updated++;
            else report.unchanged++;
          } catch (_) {
            report.failed++;
          }
          this._emitProgress({
            current: i + 1,
            message: '正在解析切片文件 ' + (i + 1) + ' / ' + tasks.length,
          });
        }
      };
      const n = Math.min(this._concurrency, Math.max(1, tasks.length));
      await Promise.all(Array.from({ length: n }, worker));

      // 只对本次扫描的目录做 missing 判断，其它目录的记录不动
      const scannedFolderIds = new Set(folders.map((f) => String(f.id)));
      for (const rec of Object.values(this._data.items)) {
        if (!scannedFolderIds.has(String(rec.folderId || ''))) continue;
        if (seen.has(U.pathKey(rec.path))) continue;
        if (rec.status !== 'missing') {
          rec.status = 'missing';
          rec.parseError = null;
          rec.updatedAt = Date.now();
          report.missing++;
        }
      }
      for (const folder of folders) folder.lastScanAt = Date.now();
      await this._save();
      report.duration = Date.now() - startedAt;
      this._emitProgress({
        phase: 'done', running: false, current: tasks.length, total: tasks.length,
        message: '扫描完成', percent: 100,
      });
      this.emit('changed', { reason: 'scan', stats: this.stats(), report });
      return report;
    } finally {
      this._scanning = false;
      if (this._progress.phase !== 'done') {
        this._emitProgress({ running: false, phase: 'idle', message: '' });
      }
    }
  }

  async _walk(folder, dir, out, depth) {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (_) { return; }
    for (const ent of entries) {
      const name = String(ent.name || '');
      if (!name || name.startsWith('.')) continue;
      const full = path.join(dir, name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.some((x) => String(x).toLowerCase() === name.toLowerCase())) continue;
        if (!folder.recursive && depth > 0) continue;
        await this._walk(folder, full, out, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!sliced3mf.isSlicedFile(name)) continue;
      out.push(full);
    }
  }

  async _scanOne(folder, file, force) {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return 'unchanged';
    const id = idFor(file);
    const old = this._data.items[id] || null;
    const mtimeMs = Math.round(stat.mtimeMs);
    const same = old && Number(old.size) === Number(stat.size)
      && Math.round(Number(old.mtimeMs) || 0) === mtimeMs
      && old.status === 'ready'
      && (!old.thumbnail || await this._thumbExists(old.thumbnail));
    if (!force && same) {
      if (folder) {
        old.folderId = folder.id;
        old.relativePath = path.relative(folder.path, file);
      }
      return 'unchanged';
    }

    const info = await sliced3mf.inspect(file, { withThumbnail: true });
    if (!info || info.ok === false) {
      const rec = this._baseRecord(id, folder, file, stat, old);
      rec.status = 'error';
      rec.parseError = (info && info.error) || '解析失败';
      rec.plateCount = 0;
      rec.plates = [];
      this._data.items[id] = rec;
      return old ? 'updated' : 'added';
    }

    const rec = this._baseRecord(id, folder, file, stat, old);
    rec.title = info.title || rec.fileName;
    rec.ext = info.ext || path.extname(rec.fileName).toLowerCase();
    rec.status = info.status || 'ready';
    rec.parseError = info.parseError || null;
    rec.thumbnailEntry = info.thumbnailEntry || null;
    rec.plateCount = Number(info.plateCount) || 0;
    rec.plates = Array.isArray(info.plates) ? info.plates : [];
    rec.printerModel = info.printerModel || null;
    rec.printerModelId = info.printerModelId || null;
    rec.nozzleDiameter = info.nozzleDiameter || null;
    rec.slicer = info.slicer || null;
    rec.slicerName = info.slicerName || null;
    rec.slicerVersion = info.slicerVersion || null;
    rec.layerHeight = info.layerHeight || null;
    rec.weightG = info.weightG || null;
    rec.predictionSec = info.predictionSec || null;
    rec.filamentColors = Array.isArray(info.filamentColors) ? info.filamentColors : [];
    rec.filamentTypes = Array.isArray(info.filamentTypes) ? info.filamentTypes : [];
    rec.hasMultiColor = !!info.hasMultiColor;

    const thumb = await this._writeThumb(id, file, stat, info.thumbnail, old);
    rec.thumbnail = thumb || (old && old.thumbnail && await this._thumbExists(old.thumbnail) ? old.thumbnail : null);
    this._data.items[id] = rec;
    return old ? 'updated' : 'added';
  }

  /**
   * 把指定文件直接导入切片索引（不要求它位于已添加的切片目录里）。
   * 旧模型库里的 .gcode.3mf 迁移时用；只读源文件，不复制。
   */
  async importFiles(files) {
    const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    const failed = [];
    for (const file of list) {
      if (!sliced3mf.isSlicedFile(file)) {
        failed.push({ file, error: '不是 .gcode / .gcode.3mf 文件' });
        continue;
      }
      try {
        const stat = await fsp.stat(file);
        if (!stat.isFile()) throw new Error('不是文件');
        const result = await this._scanOne(null, file, true);
        if (result === 'added') added++;
        else if (result === 'updated') updated++;
        else unchanged++;
      } catch (e) {
        failed.push({ file, error: (e && e.message) || String(e) });
      }
    }
    if (added || updated || unchanged) {
      await this._save();
      this.emit('changed', { reason: 'import', stats: this.stats() });
    }
    return { added, updated, unchanged, failed, total: list.length };
  }

  /**
   * 旧切片记录可能只有 slicerVersion，没有 slicer 标识；
   * 重解析有源文件的记录，补上切片软件 logo 所需字段。只读源文件。
   */
  async refreshSlicerInfo() {
    const pending = Object.values(this._data.items)
      .filter((rec) => rec && rec.status === 'ready' && !rec.slicer);
    const failed = [];
    let updated = 0;
    for (const rec of pending) {
      try {
        const stat = await fsp.stat(rec.path);
        if (!stat.isFile()) continue;
        const result = await this._scanOne(null, rec.path, true);
        if (result === 'updated') updated++;
      } catch (e) {
        failed.push({ id: rec.id, error: (e && e.message) || String(e) });
      }
    }
    if (updated) {
      await this._save();
      this.emit('changed', { reason: 'slicer-refresh', stats: this.stats() });
    }
    return { checked: pending.length, updated, failed };
  }

  _baseRecord(id, folder, file, stat, old) {
    return {
      id,
      path: U.normalizePath(file),
      fileName: path.basename(file),
      title: path.basename(file).replace(/\.gcode\.3mf$/i, '').replace(/\.gcode$/i, ''),
      ext: /\.gcode\.3mf$/i.test(file) ? '.gcode.3mf' : '.gcode',
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      createdAt: (old && old.createdAt) || Date.now(),
      updatedAt: Date.now(),
      folderId: (folder && folder.id) || (old && old.folderId) || null,
      relativePath: folder && folder.path ? path.relative(folder.path, file) : ((old && old.relativePath) || null),
      status: 'ready',
      parseError: null,
      thumbnail: (old && old.thumbnail) || null,
      thumbnailEntry: null,
      plateCount: 0,
      plates: [],
      printerModel: null,
      printerModelId: null,
      nozzleDiameter: null,
      slicerVersion: null,
      layerHeight: null,
      weightG: null,
      predictionSec: null,
      filamentColors: [],
      filamentTypes: [],
      hasMultiColor: false,
    };
  }

  async _writeThumb(id, file, stat, thumbnail, old) {
    const data = thumbnail && thumbnail.data;
    if (!data || !data.length) return null;
    const name = crypto.createHash('sha1')
      .update(U.pathKey(file) + '|' + stat.size + '|' + Math.round(stat.mtimeMs))
      .digest('hex').slice(0, 24) + thumbExt(thumbnail);
    const target = path.join(this._thumbDir(), name);
    try {
      await atomicWrite(target, Buffer.isBuffer(data) ? data : Buffer.from(data));
      if (old && old.thumbnail && old.thumbnail !== name) await this._deleteThumb(old.thumbnail);
      return name;
    } catch (_) {
      return null;
    }
  }

  async _thumbExists(name) {
    if (!name) return false;
    try { return (await fsp.stat(path.join(this._thumbDir(), path.basename(String(name))))).isFile(); }
    catch (_) { return false; }
  }

  async _deleteThumb(name) {
    if (!name) return;
    try { await fsp.unlink(path.join(this._thumbDir(), path.basename(String(name)))); }
    catch (_) { /* 不存在忽略 */ }
  }

  async remove(ids) {
    const list = Array.isArray(ids) ? ids.map(String) : [String(ids)];
    let removed = 0;
    for (const id of list) {
      const rec = this._data.items[id];
      if (!rec) continue;
      await this._deleteThumb(rec.thumbnail);
      delete this._data.items[id];
      removed++;
    }
    if (removed) {
      await this._save();
      this.emit('changed', { reason: 'remove', stats: this.stats() });
    }
    return { removed };
  }

  /** 记录最近一次发送到打印机的时间与设备，便于卡片与历史展示 */
  async recordSent(id, printerId, printerName) {
    const rec = this._data.items[String(id)];
    if (!rec) return null;
    rec.lastSentAt = Date.now();
    rec.lastPrinterId = String(printerId || '');
    rec.lastPrinterName = String(printerName || '');
    rec.updatedAt = rec.lastSentAt;
    await this._save();
    this.emit('changed', { reason: 'sent', id: rec.id, stats: this.stats() });
    return { ...rec };
  }

  /** 清理不再被引用、也不在保留集合中的缩略图（供后续维护入口用） */
  async pruneThumbs() {
    const refs = new Set(Object.values(this._data.items).map((r) => r.thumbnail).filter(Boolean));
    let removed = 0;
    try {
      const entries = await fsp.readdir(this._thumbDir(), { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || refs.has(ent.name)) continue;
        try { await fsp.unlink(path.join(this._thumbDir(), ent.name)); removed++; } catch (_) { /* 忽略 */ }
      }
    } catch (_) { /* 目录不存在 */ }
    return { removed };
  }
}

/**
 * 判断一份切片记录与目标打印机是否可能兼容。
 * 只做明确的品牌提示（不硬拦截，由用户最终决定）。
 */
function checkPrinterCompatibility(rec, printer) {
  const slicer = String((rec && rec.slicer) || '').toLowerCase();
  const model = String((rec && (rec.printerModel || rec.printerModelId)) || '').toLowerCase();
  const kind = String((printer && (printer.kind || printer.brand)) || '').toLowerCase();
  if (!kind) return { compatible: true, level: 'unknown', reason: '' };
  if (slicer === 'bambu' || /bambu|x1c|p1s|p1p|a1\b|h2d/i.test(model)) {
    if (kind === 'bambu') return { compatible: true, level: 'match', reason: '' };
    return { compatible: false, level: 'mismatch', reason: '此切片来自拓竹，可能与当前打印机不兼容' };
  }
  if (slicer === 'snapmaker' || /snapmaker|u1\b|j1\b/i.test(model)) {
    if (kind === 'snapmaker' || kind === 'moonraker') return { compatible: true, level: 'match', reason: '' };
    return { compatible: false, level: 'mismatch', reason: '此切片来自快造，可能与当前打印机不兼容' };
  }
  if (slicer === 'creality' && kind === 'creality') return { compatible: true, level: 'match', reason: '' };
  if (slicer === 'anycubic' && kind === 'anycubic') return { compatible: true, level: 'match', reason: '' };
  return { compatible: true, level: 'unknown', reason: '' };
}

module.exports = SlicedService;
module.exports.idFor = idFor;
module.exports.normalizeData = normalizeData;
module.exports.checkPrinterCompatibility = checkPrinterCompatibility;
