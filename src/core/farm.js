'use strict';
/**
 * 3D 打印农场核心引擎（纯 Node，不依赖 Electron）
 *
 * 职责：
 *   1. 命名切片预设库：从用户提供的已切片文件（.gcode / .gcode.3mf）提取机器、工艺、耗材配置，
 *      保存为命名预设（如「拓竹A2L-petg-手办预设」）及可供 CLI 加载的 JSON 文件。
 *   2. 无头批量切片调度：按预设/品牌自动匹配拓竹（Bambu Studio）或快造（Snapmaker Orca）切片软件，
 *      支持「每模型独立一盘（可设份数 ×N）」和「合并自动拼盘」两种模式，产物写入 farm-sliced/。
 *   3. 切片成品库与批量派单队列：集中存储切好的 .gcode.3mf，支持多选批量分配给匹配品牌的打印机；
 *      空闲机立刻开打，忙机进队列，打完后由用户确认清板再一键发下一盘。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cp = require('child_process');
const EventEmitter = require('events');
const AdmZip = require('adm-zip');

const paths = require('./paths');
const U = require('./utils');
const sliced3mf = require('./sliced3mf');

const SCHEMA_VERSION = 1;
const MAX_GCODE_TAIL_BYTES = 512 * 1024;
const MAX_GCODE_HEAD_BYTES = 128 * 1024;
const DEFAULT_SLICE_TIMEOUT_MS = 10 * 60 * 1000;

function emptyData() {
  return {
    schemaVersion: SCHEMA_VERSION,
    presets: [],
    outputs: [],
    queue: [],
    updatedAt: 0,
  };
}

function atomicWrite(target, data) {
  const tmp = target + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  return fsp.writeFile(tmp, data)
    .then(() => fsp.rename(tmp, target))
    .catch(async (e) => {
      if (e && (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES')) {
        try { await fsp.unlink(target); } catch (_) { /* 忽略 */ }
        await fsp.rename(tmp, target);
        return;
      }
      try { await fsp.unlink(tmp); } catch (_) { /* 忽略 */ }
      throw e;
    });
}

function firstScalar(v) {
  if (Array.isArray(v)) return v.length ? v[0] : '';
  return v == null ? '' : v;
}

function cleanStr(v) {
  const s = String(firstScalar(v) || '').trim();
  return s.replace(/^"(.*)"$/, '$1').trim();
}

function numVal(v) {
  const s = cleanStr(v).replace(/[^\d.-]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 归一化品牌：bambu / snapmaker / orca / other */
function detectBrand({ slicerId, slicerName, printerModel, printerSettingsId, rawText } = {}) {
  const joined = [slicerId, slicerName, printerModel, printerSettingsId, rawText]
    .filter(Boolean).join(' ');
  if (/snapmaker|快造|\bu1\b/i.test(joined)) return 'snapmaker';
  if (/bambu|拓竹|\bbbl\b|\ba1\b|\ba2|\bp1[ps]|\bx1[ce]?|\bh2d/i.test(joined)) return 'bambu';
  if (/orca/i.test(joined)) return 'orca';
  return 'other';
}

function brandLabel(brand) {
  if (brand === 'bambu') return '拓竹 Bambu';
  if (brand === 'snapmaker') return '快造 Snapmaker';
  if (brand === 'orca') return 'OrcaSlicer';
  return '通用';
}

/** 解析 G-code 里的 `; CONFIG_BLOCK_START ... ; CONFIG_BLOCK_END` 或 `; key = value` 注释 */
function parseGcodeConfigBlock(text) {
  const src = String(text || '');
  const out = {};
  const startIdx = src.indexOf('CONFIG_BLOCK_START');
  const endIdx = startIdx >= 0 ? src.indexOf('CONFIG_BLOCK_END', startIdx) : -1;
  const block = startIdx >= 0
    ? src.slice(startIdx, endIdx > startIdx ? endIdx : undefined)
    : src;
  const lines = block.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith(';')) continue;
    const m = /^;\s*([a-zA-Z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (/^\[.*\]$/.test(val)) {
      try { val = JSON.parse(val); } catch (_) { /* 保留原串 */ }
    } else if (/^".*"$/.test(val)) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * 将提取出的原始配置拆分为 Bambu Studio / Snapmaker Orca CLI 可接受的
 * settings.json（机器+工艺）与 filament.json（耗材）。
 */
function splitCliConfigs(rawConfig, meta) {
  const src = (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig))
    ? rawConfig : {};
  const settings = {};
  const filament = {};

  const FILAMENT_PREFIXES = [
    'filament_', 'nozzle_temperature', 'hot_plate_temp', 'cool_plate_temp',
    'eng_plate_temp', 'textured_plate_temp', 'bed_temperature', 'fan_',
    'slow_down_', 'overhang_fan_', 'close_fan_', 'full_fan_', 'reduce_fan_',
    'pressure_advance', 'enable_pressure_advance', 'chamber_temperature',
    'activate_chamber_temp_control',
  ];

  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || v === null) continue;
    if (k === 'version' || k === 'from' || k === 'type' || k === 'name' || k === 'inherits') continue;
    const isFil = FILAMENT_PREFIXES.some((p) => k.startsWith(p));
    if (isFil) {
      filament[k] = Array.isArray(v) ? v : [String(v)];
    } else {
      settings[k] = v;
    }
  }

  settings.type = 'process';
  settings.from = 'User';
  settings.name = meta.processSettingsId || meta.suggestedName || 'PrintShelf Process';
  if (meta.printerSettingsId && !settings.printer_settings_id) {
    settings.printer_settings_id = meta.printerSettingsId;
  }
  if (meta.printerModel && !settings.printer_model) {
    settings.printer_model = meta.printerModel;
  }

  filament.type = 'filament';
  filament.from = 'User';
  filament.name = meta.filamentSettingsId || (meta.filamentType ? (meta.filamentType + ' @PrintShelf') : 'PrintShelf Filament');
  if (meta.filamentType && !filament.filament_type) {
    filament.filament_type = [meta.filamentType];
  }
  if (meta.nozzleTemp && !filament.nozzle_temperature) {
    filament.nozzle_temperature = [String(meta.nozzleTemp)];
  }
  if (meta.bedTemp && !filament.textured_plate_temp) {
    filament.textured_plate_temp = [String(meta.bedTemp)];
    filament.hot_plate_temp = [String(meta.bedTemp)];
  }

  return { settings, filament };
}

/**
 * 从已切片文件（.gcode.3mf 或 .gcode）中提取切片预设。
 * 返回 { ok, presetDraft } 或 { ok: false, error }。
 */
async function extractPresetFromSliced(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '请选择一个已切片的 .gcode 或 .gcode.3mf 文件' };
  }
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: '文件不存在：' + abs };
  }
  const lower = abs.toLowerCase();
  const is3mf = lower.endsWith('.3mf');
  const isGcode = lower.endsWith('.gcode') || lower.endsWith('.gco') || lower.endsWith('.g');
  if (!is3mf && !isGcode) {
    return { ok: false, error: '仅支持已切片的 .gcode 或 .gcode.3mf 文件' };
  }

  let rawConfig = {};
  let headText = '';
  let inspected = null;

  try {
    inspected = await sliced3mf.inspect(abs);
  } catch (_) {
    inspected = null;
  }

  if (is3mf) {
    try {
      const zip = new AdmZip(abs);
      const entries = zip.getEntries();
      const projEntry = entries.find((e) => /^metadata\/project_settings\.config$/i.test(e.entryName.replace(/\\/g, '/')));
      if (projEntry) {
        const txt = projEntry.getData().toString('utf8');
        try {
          const parsed = JSON.parse(txt);
          if (parsed && typeof parsed === 'object') rawConfig = parsed;
        } catch (_) { /* 尝试兼容非 JSON 情况 */ }
      }
      const plateEntry = entries.find((e) => /^metadata\/plate_\d+\.gcode$/i.test(e.entryName.replace(/\\/g, '/')));
      if (plateEntry) {
        const buf = plateEntry.getData();
        headText = buf.toString('utf8', 0, Math.min(buf.length, MAX_GCODE_HEAD_BYTES));
        if (!Object.keys(rawConfig).length) {
          const tailStart = Math.max(0, buf.length - MAX_GCODE_TAIL_BYTES);
          const tailText = buf.toString('utf8', tailStart);
          rawConfig = parseGcodeConfigBlock(headText + '\n' + tailText);
        }
      }
    } catch (e) {
      return { ok: false, error: '读取 .gcode.3mf 失败：' + (e && e.message) };
    }
  } else {
    try {
      const st = await fsp.stat(abs);
      const fh = await fsp.open(abs, 'r');
      try {
        const headLen = Math.min(st.size, MAX_GCODE_HEAD_BYTES);
        const headBuf = Buffer.alloc(headLen);
        if (headLen > 0) await fh.read(headBuf, 0, headLen, 0);
        headText = headBuf.toString('utf8');

        const tailLen = Math.min(st.size, MAX_GCODE_TAIL_BYTES);
        const tailStart = Math.max(0, st.size - tailLen);
        const tailBuf = Buffer.alloc(tailLen);
        if (tailLen > 0) await fh.read(tailBuf, 0, tailLen, tailStart);
        const tailText = tailBuf.toString('utf8');

        rawConfig = parseGcodeConfigBlock(headText + '\n' + tailText);
      } finally {
        await fh.close();
      }
    } catch (e) {
      return { ok: false, error: '读取 G-code 失败：' + (e && e.message) };
    }
  }

  const parsedSlicer = sliced3mf.parseSlicer(headText);
  const slicerId = (inspected && inspected.slicerId) || parsedSlicer.id || null;
  const slicerName = (inspected && inspected.slicerName) || parsedSlicer.name || null;
  const slicerVersion = (inspected && inspected.slicerVersion) || parsedSlicer.version || null;

  const printerModel = cleanStr(rawConfig.printer_model)
    || (inspected && inspected.printer)
    || cleanStr(rawConfig.printer_settings_id)
    || '';
  const printerSettingsId = cleanStr(rawConfig.printer_settings_id) || printerModel;
  const processSettingsId = cleanStr(rawConfig.print_settings_id) || '';
  const filamentType = cleanStr(rawConfig.filament_type)
    || (inspected && Array.isArray(inspected.filamentTypes) && inspected.filamentTypes[0])
    || '';
  const filamentSettingsId = cleanStr(rawConfig.filament_settings_id) || '';
  const layerHeight = numVal(rawConfig.layer_height);
  const nozzleTemp = numVal(rawConfig.nozzle_temperature)
    || numVal(rawConfig.nozzle_temperature_initial_layer);
  const bedTemp = numVal(rawConfig.textured_plate_temp)
    || numVal(rawConfig.hot_plate_temp)
    || numVal(rawConfig.bed_temperature)
    || numVal(rawConfig.cool_plate_temp);
  const infillDensity = cleanStr(rawConfig.sparse_infill_density) || cleanStr(rawConfig.fill_density) || '';
  const wallLoops = numVal(rawConfig.wall_loops) || numVal(rawConfig.perimeters);
  const supportRaw = cleanStr(rawConfig.enable_support);
  const supportEnabled = supportRaw === '1' || supportRaw === 'true';

  const brand = detectBrand({
    slicerId, slicerName, printerModel, printerSettingsId, rawText: headText.slice(0, 2000),
  });

  if (!Object.keys(rawConfig).length && !printerModel && !slicerId) {
    return { ok: false, error: '未能从该文件解析出切片参数（请确认是由 Bambu Studio / 快造 Orca 导出的已切片文件）' };
  }

  const baseTitle = path.basename(abs)
    .replace(/\.gcode\.3mf$/i, '')
    .replace(/\.gcode$/i, '');
  const parts = [];
  if (printerModel) parts.push(printerModel.replace(/^Bambu Lab\s+/i, '拓竹').replace(/^Snapmaker\s+/i, '快造'));
  else if (brand === 'bambu') parts.push('拓竹');
  else if (brand === 'snapmaker') parts.push('快造');
  if (filamentType) parts.push(filamentType);
  if (layerHeight) parts.push(layerHeight + 'mm');
  const suggestedName = parts.length ? parts.join('-') : (baseTitle || '自定义切片预设');

  const meta = {
    brand,
    brandName: brandLabel(brand),
    slicerId,
    slicerName,
    slicerVersion,
    printerModel,
    printerSettingsId,
    processSettingsId,
    filamentType,
    filamentSettingsId,
    layerHeight,
    nozzleTemp,
    bedTemp,
    infillDensity,
    wallLoops,
    supportEnabled,
    sourceFile: abs,
    sourceFileName: path.basename(abs),
    suggestedName,
    paramCount: Object.keys(rawConfig).length,
  };
  const cliConfigs = splitCliConfigs(rawConfig, meta);
  return { ok: true, draft: meta, cliConfigs };
}

/** 构造 Bambu Studio / Snapmaker Orca / OrcaSlicer 无头切片 CLI 参数 */
function buildSliceArgs({ inputFiles, outputFile, settingsFile, filamentFile, arrange }) {
  const args = [];
  if (settingsFile) {
    args.push('--load-settings', settingsFile);
  }
  if (filamentFile) {
    args.push('--load-filaments', filamentFile);
  }
  if (arrange || inputFiles.length > 1) {
    args.push('--arrange', '1');
  }
  args.push('--slice', '0');
  args.push('--export-3mf', outputFile);
  for (const f of inputFiles) args.push(f);
  return args;
}

class FarmService extends EventEmitter {
  constructor({
    dataDir,
    store,
    library,
    slicer,
    printers,
    sendJob,
    spawnImpl,
    timeoutMs,
  } = {}) {
    super();
    this._dataDir = dataDir ? path.resolve(String(dataDir)) : null;
    this._store = store || null;
    this._library = library || null;
    this._slicer = slicer || null;
    this._printers = printers || null;
    this._sendJob = typeof sendJob === 'function' ? sendJob : null;
    this._spawn = typeof spawnImpl === 'function' ? spawnImpl : cp.spawn;
    this._timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_SLICE_TIMEOUT_MS;
    this._data = emptyData();
    this._initialized = false;
    this._writeQueue = Promise.resolve();
    this._jobs = new Map();       // jobId -> runtime batch job state
    this._activeChild = null;     // current slicing child process
    this._cancelledJobs = new Set();
  }

  _dir() { return this._dataDir || paths.getDataDir(); }
  _jsonPath() { return path.join(this._dir(), 'farm.json'); }
  _presetsDir() { return path.join(this._dir(), 'farm-presets'); }
  _slicedDir() { return path.join(this._dir(), 'farm-sliced'); }
  _thumbsDir() { return path.join(this._dir(), 'farm-thumbs'); }

  async init() {
    if (this._initialized) return this;
    for (const d of [this._dir(), this._presetsDir(), this._slicedDir(), this._thumbsDir()]) {
      await fsp.mkdir(d, { recursive: true });
    }
    try {
      const txt = await fsp.readFile(this._jsonPath(), 'utf8');
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object') {
        this._data = {
          schemaVersion: SCHEMA_VERSION,
          presets: Array.isArray(parsed.presets) ? parsed.presets : [],
          outputs: Array.isArray(parsed.outputs) ? parsed.outputs : [],
          queue: Array.isArray(parsed.queue) ? parsed.queue : [],
          updatedAt: Number(parsed.updatedAt) || 0,
        };
      }
    } catch (e) {
      if (!e || e.code !== 'ENOENT') {
        this._data = emptyData();
      }
    }
    this._initialized = true;
    return this;
  }

  _save() {
    this._data.updatedAt = U.now();
    const payload = JSON.stringify(this._data, null, 2);
    const run = this._writeQueue.then(() => atomicWrite(this._jsonPath(), payload));
    this._writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  _emit(type, payload) {
    this.emit('event', { type, ...payload, at: U.now() });
  }

  // ==================== 1. 切片预设管理 ====================

  listPresets() {
    return this._data.presets.map((p) => ({ ...p }));
  }

  getPreset(id) {
    return this._data.presets.find((p) => p.id === id) || null;
  }

  async inspectPresetSource(filePath) {
    return extractPresetFromSliced(filePath);
  }

  async importPreset({ filePath, name, note = '' }) {
    const ext = await extractPresetFromSliced(filePath);
    if (!ext.ok) throw new Error(ext.error || '提取切片预设失败');
    const id = U.uid('fpre');
    const presetDir = path.join(this._presetsDir(), id);
    await fsp.mkdir(presetDir, { recursive: true });
    const settingsFile = path.join(presetDir, 'settings.json');
    const filamentFile = path.join(presetDir, 'filament.json');
    await fsp.writeFile(settingsFile, JSON.stringify(ext.cliConfigs.settings, null, 2), 'utf8');
    await fsp.writeFile(filamentFile, JSON.stringify(ext.cliConfigs.filament, null, 2), 'utf8');

    const finalName = String(name || '').trim() || ext.draft.suggestedName;
    const record = {
      id,
      name: finalName,
      note: String(note || '').trim(),
      brand: ext.draft.brand,
      brandName: ext.draft.brandName,
      slicerId: ext.draft.slicerId,
      slicerName: ext.draft.slicerName,
      slicerVersion: ext.draft.slicerVersion,
      printerModel: ext.draft.printerModel,
      printerSettingsId: ext.draft.printerSettingsId,
      processSettingsId: ext.draft.processSettingsId,
      filamentType: ext.draft.filamentType,
      filamentSettingsId: ext.draft.filamentSettingsId,
      layerHeight: ext.draft.layerHeight,
      nozzleTemp: ext.draft.nozzleTemp,
      bedTemp: ext.draft.bedTemp,
      infillDensity: ext.draft.infillDensity,
      wallLoops: ext.draft.wallLoops,
      supportEnabled: ext.draft.supportEnabled,
      sourceFileName: ext.draft.sourceFileName,
      paramCount: ext.draft.paramCount,
      settingsFile,
      filamentFile,
      createdAt: U.now(),
      updatedAt: U.now(),
    };
    this._data.presets.unshift(record);
    await this._save();
    this._emit('presets-changed', { preset: record });
    return record;
  }

  async renamePreset(id, name, note) {
    const p = this.getPreset(id);
    if (!p) throw new Error('预设不存在');
    const clean = String(name || '').trim();
    if (!clean) throw new Error('预设名称不能为空');
    p.name = clean;
    if (note !== undefined) p.note = String(note || '').trim();
    p.updatedAt = U.now();
    await this._save();
    this._emit('presets-changed', { preset: p });
    return { ...p };
  }

  async removePreset(id) {
    const idx = this._data.presets.findIndex((p) => p.id === id);
    if (idx < 0) return { removed: false };
    const [removed] = this._data.presets.splice(idx, 1);
    await this._save();
    try {
      const dir = path.join(this._presetsDir(), removed.id);
      if (fs.existsSync(dir)) await fsp.rm(dir, { recursive: true, force: true });
    } catch (_) { /* 清理目录失败不影响数据一致 */ }
    this._emit('presets-changed', { removedId: id });
    return { removed: true };
  }

  // ==================== 2. 切片软件解析与无头批量切片 ====================

  async resolveSlicerExe(brand) {
    const targetBrand = brand === 'snapmaker' ? 'snapmaker'
      : brand === 'bambu' ? 'bambu'
      : brand === 'orca' ? 'orca' : null;
    const matchName = (s) => {
      const text = ((s && s.name) || '') + ' ' + ((s && s.exePath) || '');
      if (targetBrand === 'snapmaker') return /snapmaker|快造/i.test(text);
      if (targetBrand === 'bambu') return /bambu/i.test(text);
      if (targetBrand === 'orca') return /orca/i.test(text) && !/snapmaker|快造/i.test(text);
      return true;
    };

    const configured = (this._store && this._store.getSettings() && this._store.getSettings().slicers) || [];
    for (const s of configured) {
      if (s && s.enabled !== false && s.exePath && matchName(s) && fs.existsSync(s.exePath)) {
        return { name: s.name, exePath: s.exePath };
      }
    }
    if (this._slicer && typeof this._slicer.detect === 'function') {
      const detected = await this._slicer.detect();
      for (const s of (detected || [])) {
        if (s && s.exePath && matchName(s) && fs.existsSync(s.exePath)) {
          return { name: s.name, exePath: s.exePath };
        }
      }
    }
    return null;
  }

  listJobs() {
    return Array.from(this._jobs.values()).map((j) => ({
      ...j,
      items: j.items.map((it) => ({ ...it })),
    }));
  }

  cancelJob(jobId) {
    const job = this._jobs.get(jobId);
    if (!job || job.status === 'done' || job.status === 'cancelled') return { ok: false };
    this._cancelledJobs.add(jobId);
    if (this._activeChild && this._activeChild.jobId === jobId) {
      try { this._activeChild.proc.kill(); } catch (_) { /* 忽略 */ }
    }
    job.status = 'cancelled';
    for (const it of job.items) {
      if (it.status === 'queued' || it.status === 'slicing') it.status = 'cancelled';
    }
    this._emit('job-updated', { job: this._jobSnapshot(job) });
    return { ok: true };
  }

  _jobSnapshot(job) {
    return { ...job, items: job.items.map((it) => ({ ...it })) };
  }

  async _runSingleSlice({ jobId, exePath, inputFiles, outputFile, settingsFile, filamentFile, arrange }) {
    const args = buildSliceArgs({ inputFiles, outputFile, settingsFile, filamentFile, arrange });
    return new Promise((resolve, reject) => {
      let stderr = '';
      let stdout = '';
      let settled = false;
      const done = (err, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._activeChild && this._activeChild.proc === proc) this._activeChild = null;
        if (err) reject(err);
        else resolve(res);
      };

      let proc;
      try {
        proc = this._spawn(exePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return done(new Error('无法启动切片软件：' + (e && e.message)));
      }
      this._activeChild = { jobId, proc };

      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) { /* 忽略 */ }
        done(new Error('切片超时（超过 ' + Math.round(this._timeoutMs / 60000) + ' 分钟）'));
      }, this._timeoutMs);

      if (proc.stdout) proc.stdout.on('data', (d) => { stdout += d.toString('utf8').slice(0, 4000); });
      if (proc.stderr) proc.stderr.on('data', (d) => { stderr += d.toString('utf8').slice(0, 4000); });
      proc.on('error', (e) => done(new Error('切片进程启动失败：' + (e && e.message))));
      proc.on('close', (code) => {
        if (this._cancelledJobs.has(jobId)) {
          return done(new Error('已取消'));
        }
        if (code !== 0) {
          const msg = (stderr || stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ');
          return done(new Error('切片失败（退出码 ' + code + '）' + (msg ? '：' + msg : '')));
        }
        if (!fs.existsSync(outputFile)) {
          return done(new Error('切片进程已结束，但未生成输出文件'));
        }
        done(null, { outputFile, args });
      });
    });
  }

  async _registerOutput({ outputFile, title, preset, sourceModels, copies, mode }) {
    let info = null;
    try { info = await sliced3mf.inspect(outputFile); } catch (_) { info = null; }
    let size = 0;
    try { size = (await fsp.stat(outputFile)).size; } catch (_) { size = 0; }

    const id = U.uid('fout');
    let thumbPath = null;
    if (info && info.thumbnail && Buffer.isBuffer(info.thumbnail.data)) {
      const ext = /\.jpe?g$/i.test(String(info.thumbnail.entry || '')) ? '.jpg' : '.png';
      const dest = path.join(this._thumbsDir(), id + ext);
      try {
        await fsp.writeFile(dest, info.thumbnail.data);
        thumbPath = dest;
      } catch (_) { thumbPath = null; }
    }

    const rec = {
      id,
      path: outputFile,
      fileName: path.basename(outputFile),
      title: String(title || path.basename(outputFile, '.gcode.3mf')),
      size,
      presetId: preset.id,
      presetName: preset.name,
      brand: preset.brand,
      brandName: preset.brandName,
      printerModel: (info && info.printer) || preset.printerModel || '',
      filamentType: (info && Array.isArray(info.filamentTypes) && info.filamentTypes[0]) || preset.filamentType || '',
      filamentColors: (info && Array.isArray(info.filamentColors)) ? info.filamentColors : [],
      weightGrams: (info && info.totalWeightGrams) || null,
      timeSec: (info && info.totalTimeSec) || null,
      plateCount: Math.max(1, (info && info.plateCount) || 1),
      thumbPath,
      mode: mode || 'separate',
      copies: Math.max(1, Number(copies) || 1),
      sourceModels: Array.isArray(sourceModels) ? sourceModels : [],
      dispatchedCount: 0,
      lastDispatchedAt: null,
      createdAt: U.now(),
    };
    this._data.outputs.unshift(rec);
    await this._save();
    this._emit('outputs-changed', { output: rec });
    return rec;
  }

  /**
   * 发起无头批量切片任务。
   * @param {object} opts { modelIds, copies, presetId, mode: 'separate'|'arrange' }
   */
  async startBatchSlice({ modelIds = [], copies = {}, presetId, mode = 'separate' } = {}) {
    const preset = this.getPreset(presetId);
    if (!preset) throw new Error('请先选择一个切片预设');
    if (!Array.isArray(modelIds) || !modelIds.length) throw new Error('请先选择至少一个待切模型');

    const libModels = (this._store && this._store.getLibrary() && this._store.getLibrary().models) || {};
    const resolvedModels = [];
    for (const mid of modelIds) {
      const m = libModels[mid];
      if (m && m.path && fs.existsSync(m.path)) {
        const c = Math.max(1, Math.min(20, Math.round(Number(copies[mid]) || 1)));
        resolvedModels.push({ id: m.id, name: m.name || path.basename(m.path), path: m.path, copies: c });
      }
    }
    if (!resolvedModels.length) throw new Error('选中的模型文件在磁盘上均不存在');

    const slicerInfo = await this.resolveSlicerExe(preset.brand);
    if (!slicerInfo) {
      const need = preset.brand === 'snapmaker' ? '快造 Orca（Snapmaker Orca）'
        : preset.brand === 'bambu' ? 'Bambu Studio' : '切片软件';
      throw new Error('未找到匹配的 ' + need + '，请先安装或在「设置 → 切片软件」中指定路径');
    }

    const jobId = U.uid('fjob');
    const safePreset = U.safeFileName(preset.name).slice(0, 28) || 'preset';
    const stamp = String(Date.now()).slice(-6);
    const items = [];

    if (mode === 'arrange') {
      const inputFiles = [];
      for (const m of resolvedModels) {
        for (let k = 0; k < m.copies; k++) inputFiles.push(m.path);
      }
      const title = resolvedModels.length === 1
        ? (resolvedModels[0].name + (resolvedModels[0].copies > 1 ? ' ×' + resolvedModels[0].copies : ''))
        : ('拼盘_' + resolvedModels[0].name + '_等' + resolvedModels.length + '件');
      const outName = U.safeFileName(title).slice(0, 60) + '_' + safePreset + '_' + stamp + '.gcode.3mf';
      items.push({
        id: U.uid('fit'),
        title,
        inputFiles,
        outputFile: path.join(this._slicedDir(), outName),
        arrange: true,
        copies: inputFiles.length,
        sourceModels: resolvedModels.map((m) => ({ id: m.id, name: m.name, copies: m.copies })),
        status: 'queued',
        error: '',
        outputId: null,
        startedAt: null,
        finishedAt: null,
      });
    } else {
      for (let i = 0; i < resolvedModels.length; i++) {
        const m = resolvedModels[i];
        const inputFiles = [];
        for (let k = 0; k < m.copies; k++) inputFiles.push(m.path);
        const title = m.name + (m.copies > 1 ? ' ×' + m.copies : '');
        const outName = U.safeFileName(m.name).slice(0, 60) + (m.copies > 1 ? '_x' + m.copies : '')
          + '_' + safePreset + '_' + stamp + '_' + (i + 1) + '.gcode.3mf';
        items.push({
          id: U.uid('fit'),
          title,
          inputFiles,
          outputFile: path.join(this._slicedDir(), outName),
          arrange: m.copies > 1,
          copies: m.copies,
          sourceModels: [{ id: m.id, name: m.name, copies: m.copies }],
          status: 'queued',
          error: '',
          outputId: null,
          startedAt: null,
          finishedAt: null,
        });
      }
    }

    const job = {
      id: jobId,
      presetId: preset.id,
      presetName: preset.name,
      brand: preset.brand,
      slicerName: slicerInfo.name,
      slicerExe: slicerInfo.exePath,
      mode,
      total: items.length,
      done: 0,
      failed: 0,
      status: 'running',
      items,
      createdAt: U.now(),
      finishedAt: null,
    };
    this._jobs.set(jobId, job);
    this._emit('job-updated', { job: this._jobSnapshot(job) });

    // 异步串行执行（避免多实例同时拉起切片软件撑爆 CPU/内存）
    this._executeJob(job, preset).catch((e) => {
      job.status = 'failed';
      job.error = (e && e.message) || String(e);
      job.finishedAt = U.now();
      this._emit('job-updated', { job: this._jobSnapshot(job) });
    });

    return this._jobSnapshot(job);
  }

  async _executeJob(job, preset) {
    const settingsFile = preset.settingsFile && fs.existsSync(preset.settingsFile) ? preset.settingsFile : null;
    const filamentFile = preset.filamentFile && fs.existsSync(preset.filamentFile) ? preset.filamentFile : null;

    for (const item of job.items) {
      if (this._cancelledJobs.has(job.id)) {
        item.status = 'cancelled';
        continue;
      }
      item.status = 'slicing';
      item.startedAt = U.now();
      this._emit('job-updated', { job: this._jobSnapshot(job) });

      try {
        await this._runSingleSlice({
          jobId: job.id,
          exePath: job.slicerExe,
          inputFiles: item.inputFiles,
          outputFile: item.outputFile,
          settingsFile,
          filamentFile,
          arrange: item.arrange,
        });
        const outRec = await this._registerOutput({
          outputFile: item.outputFile,
          title: item.title,
          preset,
          sourceModels: item.sourceModels,
          copies: item.copies,
          mode: job.mode,
        });
        item.status = 'done';
        item.outputId = outRec.id;
        item.finishedAt = U.now();
        job.done++;
      } catch (e) {
        if (this._cancelledJobs.has(job.id)) {
          item.status = 'cancelled';
        } else {
          item.status = 'failed';
          item.error = (e && e.message) || String(e);
          job.failed++;
        }
        item.finishedAt = U.now();
      }
      this._emit('job-updated', { job: this._jobSnapshot(job) });
    }

    job.status = this._cancelledJobs.has(job.id)
      ? 'cancelled'
      : (job.failed > 0 && job.done === 0 ? 'failed' : 'done');
    job.finishedAt = U.now();
    this._emit('job-updated', { job: this._jobSnapshot(job) });
  }

  // ==================== 3. 切片成品库 & 批量派单队列 ====================

  listOutputs() {
    return this._data.outputs.map((o) => ({
      ...o,
      exists: !!(o.path && fs.existsSync(o.path)),
    }));
  }

  getOutput(id) {
    return this._data.outputs.find((o) => o.id === id) || null;
  }

  async removeOutput(id, { deleteFile = false } = {}) {
    const idx = this._data.outputs.findIndex((o) => o.id === id);
    if (idx < 0) return { removed: false };
    const [rec] = this._data.outputs.splice(idx, 1);
    await this._save();
    if (deleteFile && rec.path && fs.existsSync(rec.path)) {
      try { await fsp.unlink(rec.path); } catch (_) { /* 忽略 */ }
    }
    if (rec.thumbPath && fs.existsSync(rec.thumbPath)) {
      try { await fsp.unlink(rec.thumbPath); } catch (_) { /* 忽略 */ }
    }
    this._emit('outputs-changed', { removedId: id });
    return { removed: true };
  }

  listQueue() {
    return this._data.queue.map((q) => ({ ...q }));
  }

  /**
   * 批量分配切片成品给多台打印机：
   *   - 严格按品牌匹配（拓竹成品只发拓竹机，快造成品只发快造机）
   *   - 当前空闲且本轮尚未派发的打印机立即开打
   *   - 忙碌或同机多余任务自动排入该机待打队列，打完确认清板后一键开打下一盘
   */
  async dispatchBatch({ outputIds = [], printerIds = [] } = {}) {
    if (!Array.isArray(outputIds) || !outputIds.length) throw new Error('请先选择至少一个切片成品');
    if (!Array.isArray(printerIds) || !printerIds.length) throw new Error('请先选择至少一台目标打印机');
    if (!this._sendJob) throw new Error('打印派发服务尚未就绪');

    const snaps = (this._printers && typeof this._printers.snapshot === 'function')
      ? this._printers.snapshot() : [];
    const snapMap = new Map(snaps.map((s) => [s.id, s]));
    const targetPrinters = printerIds
      .map((pid) => snapMap.get(pid))
      .filter(Boolean);
    if (!targetPrinters.length) throw new Error('未找到选中的打印机');

    const started = [];
    const queued = [];
    const skipped = [];
    const busyNow = new Set(
      targetPrinters
        .filter((p) => p.state !== 'idle' && p.state !== 'finished')
        .map((p) => p.id)
    );
    const loadCount = new Map(targetPrinters.map((p) => [
      p.id,
      this._data.queue.filter((q) => q.printerId === p.id && q.status === 'queued').length
        + (busyNow.has(p.id) ? 1 : 0),
    ]));

    for (const oid of outputIds) {
      const out = this.getOutput(oid);
      if (!out || !out.path || !fs.existsSync(out.path)) {
        skipped.push({ outputId: oid, reason: '切片文件不存在' });
        continue;
      }
      const compatible = targetPrinters.filter((p) => {
        if (!out.brand || out.brand === 'other' || out.brand === 'orca') return true;
        const pBrand = p.brand
          || (p.type === 'bambu' ? 'bambu' : (p.type === 'moonraker' || p.type === 'snapmaker' ? 'snapmaker' : 'other'));
        return pBrand === out.brand;
      });
      if (!compatible.length) {
        skipped.push({
          outputId: out.id,
          title: out.title,
          reason: '所选打印机与该切片品牌（' + brandLabel(out.brand) + '）不匹配',
        });
        continue;
      }
      // 优先挑选当前负载最轻且在线的打印机
      compatible.sort((a, b) => {
        const aOff = a.state === 'offline' ? 1 : 0;
        const bOff = b.state === 'offline' ? 1 : 0;
        if (aOff !== bOff) return aOff - bOff;
        return (loadCount.get(a.id) || 0) - (loadCount.get(b.id) || 0);
      });
      const chosen = compatible[0];
      loadCount.set(chosen.id, (loadCount.get(chosen.id) || 0) + 1);

      const canStartNow = !busyNow.has(chosen.id) && chosen.state === 'idle';
      if (canStartNow) {
        busyNow.add(chosen.id);
        try {
          await this._sendJob(chosen.id, out.path, { plate: 1 });
          out.dispatchedCount = (out.dispatchedCount || 0) + 1;
          out.lastDispatchedAt = U.now();
          started.push({ outputId: out.id, title: out.title, printerId: chosen.id, printerName: chosen.name });
        } catch (e) {
          skipped.push({
            outputId: out.id,
            title: out.title,
            printerId: chosen.id,
            reason: (e && e.message) || '发送失败',
          });
        }
      } else {
        const qItem = {
          id: U.uid('fque'),
          outputId: out.id,
          title: out.title,
          path: out.path,
          brand: out.brand,
          presetName: out.presetName,
          printerId: chosen.id,
          printerName: chosen.name,
          status: 'queued',
          createdAt: U.now(),
        };
        this._data.queue.push(qItem);
        queued.push(qItem);
      }
    }

    await this._save();
    this._emit('queue-changed', { started, queued, skipped });
    return { started, queued, skipped };
  }

  /** 用户确认某台打印机已清板后，派发该机队列中的下一盘 */
  async startNextInQueue(printerId) {
    if (!this._sendJob) throw new Error('打印派发服务尚未就绪');
    const idx = this._data.queue.findIndex((q) => q.printerId === printerId && q.status === 'queued');
    if (idx < 0) throw new Error('该打印机当前没有排队任务');
    const item = this._data.queue[idx];
    if (!item.path || !fs.existsSync(item.path)) {
      this._data.queue.splice(idx, 1);
      await this._save();
      this._emit('queue-changed', { removedId: item.id });
      throw new Error('排队中的切片文件已不存在，已自动移出队列');
    }
    await this._sendJob(printerId, item.path, { plate: 1 });
    this._data.queue.splice(idx, 1);
    const out = this.getOutput(item.outputId);
    if (out) {
      out.dispatchedCount = (out.dispatchedCount || 0) + 1;
      out.lastDispatchedAt = U.now();
    }
    await this._save();
    this._emit('queue-changed', { startedItem: item });
    return { ok: true, item };
  }

  async removeFromQueue(queueId) {
    const idx = this._data.queue.findIndex((q) => q.id === queueId);
    if (idx < 0) return { removed: false };
    this._data.queue.splice(idx, 1);
    await this._save();
    this._emit('queue-changed', { removedId: queueId });
    return { removed: true };
  }
}

module.exports = {
  FarmService,
  extractPresetFromSliced,
  parseGcodeConfigBlock,
  buildSliceArgs,
  detectBrand,
  brandLabel,
};
