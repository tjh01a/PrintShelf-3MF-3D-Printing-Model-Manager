'use strict';
/**
 * 创想三维（Creality Print）3MF 机型转换器。
 * 纯 Node 实现：禁止 require('electron')。
 *
 * 职责：
 *   把拓竹 MakerWorld 下载的 .3mf 自动转换为指定创想三维机型工程（默认 SPARKX i7 0.4 nozzle）：
 *   - 完整保留 3D/ 模型网格、分盘布局与多色涂色数据（filament_colour / filament_type / model_settings）；
 *   - 清理拓竹专属机型、热床尺寸与启动/换料 G-code，写入目标创想机型配置与 creality.config；
 *   - 产物写入 <数据目录>/creality-cache/*-creality.3mf，源文件只读不动。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const corePaths = require('./paths');

const PROJECT_CFG_RE = /^metadata\/project_settings\.config$/i;
const CREALITY_CFG_RE = /^metadata\/creality\.config$/i;
const BAMBU_MACHINE_RE = /bambu|^\s*(a1|p1|x1|h2)\b/i;

const DEFAULT_CREALITY_MACHINE = 'SPARKX i7 0.4 nozzle';

/** 内置 SPARKX i7 兜底配置（未安装 Creality Print 时也可正常转换） */
const BUILTIN_MACHINES = {
  'SPARKX i7 0.4 nozzle': {
    name: 'SPARKX i7 0.4 nozzle',
    printer_model: 'SPARKX i7',
    printer_variant: '0.4',
    printable_area: ['0x0', '260x0', '260x260', '0x260'],
    printable_height: '255',
    nozzle_diameter: ['0.4'],
    gcode_flavor: 'klipper',
    default_print_profile: '0.20mm Standard @SPARKX i7 0.4 nozzle',
    default_filament_profile: ['Hyper PLA @SPARKX i7 0.4 nozzle'],
  },
};

const CREALITY_CFG_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<config>',
  '    <metadata key="Company" value="Creality"/>',
  '    <metadata key="Application" value="Creality_Print"/>',
  '    <metadata key="FileVersion" value="1.0"/>',
  '    <metadata key="ProfileVersion" value="V3.19.0"/>',
  '</config>',
  '',
].join('\n');

/** 仅清理拓竹机型与 G-code 绑定字段，保留 filament_colour / filament_type 等多色映射 */
const STRIP_EXACT_KEYS = new Set([
  'printer_model',
  'printer_settings_id',
  'printer_variant',
  'printer_technology',
  'printer_notes',
  'inherits',
  'machine_start_gcode',
  'machine_end_gcode',
  'machine_pause_gcode',
  'layer_change_gcode',
  'time_lapse_gcode',
  'change_filament_gcode',
  'before_layer_change_gcode',
  'template_custom_gcode',
  'printable_area',
  'printable_height',
  'bed_exclude_area',
  'extruder_offset',
  'nozzle_diameter',
  'nozzle_type',
  'nozzle_hrc',
  'default_print_profile',
  'print_settings_id',
  'filament_settings_id',
]);

function shouldStripKey(key) {
  if (STRIP_EXACT_KEYS.has(key)) return true;
  return key.startsWith('machine_max_') || key.startsWith('machine_min_');
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function safeFileName(s) {
  return String(s || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'model';
}

function isBambuConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const model = String(cfg.printer_model || '');
  const pid = String(cfg.printer_settings_id || '');
  const inherits = String(cfg.inherits || '');
  const from = String(cfg.from || '');
  if (BAMBU_MACHINE_RE.test(model) || /bambu/i.test(pid) || /bambu/i.test(inherits) || /bambu/i.test(from)) {
    return true;
  }
  return Boolean(cfg.machine_start_gcode && (model || pid));
}

function parseArea(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return ['0x0', '260x0', '260x260', '0x260'];
}

function findCrealityProfileDirs(crealityExePath) {
  const dirs = [];
  if (crealityExePath) {
    dirs.push(path.join(path.dirname(String(crealityExePath)), 'resources', 'profiles', 'Creality', 'machine'));
  }
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'D:\\Program Files']
    .filter(Boolean);
  for (const r of roots) {
    const parent = path.join(r, 'Creality');
    try {
      const subs = fs.readdirSync(parent, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^creality\s*print/i.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
      for (const sub of subs) {
        dirs.push(path.join(parent, sub, 'resources', 'profiles', 'Creality', 'machine'));
      }
    } catch (_) { /* 忽略不存在目录 */ }
  }
  return dirs.filter((d, i, arr) => arr.indexOf(d) === i && fs.existsSync(d));
}

/** 读取本机 Creality Print 所有可用机型（按常用度 + 名称排序，SPARKX i7 排最前） */
function loadCrealityMachines(crealityExePath) {
  const map = new Map();
  for (const [k, v] of Object.entries(BUILTIN_MACHINES)) map.set(k, v);

  for (const dir of findCrealityProfileDirs(crealityExePath)) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('fdm_') && !f.endsWith('_model.json'));
    } catch (_) { continue; }
    for (const f of files) {
      try {
        const raw = fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, '');
        const j = JSON.parse(raw);
        if (!j || j.instantiation !== 'true' || !j.name) continue;
        const name = String(j.name);
        if (map.has(name) && name !== DEFAULT_CREALITY_MACHINE) continue;
        const nozzle = Array.isArray(j.nozzle_diameter) ? j.nozzle_diameter.map(String)
          : (j.nozzle_diameter ? [String(j.nozzle_diameter)] : ['0.4']);
        const variant = String(j.printer_variant || nozzle[0] || '0.4');
        const model = String(j.printer_model || name.replace(/\s+\d+(\.\d+)?\s*nozzle$/i, ''));
        const defFil = Array.isArray(j.default_filament_profile) ? j.default_filament_profile
          : (j.default_filament_profile ? [String(j.default_filament_profile)] : [`Hyper PLA @${name}`]);
        map.set(name, {
          name,
          printer_model: model,
          printer_variant: variant,
          printable_area: parseArea(j.printable_area),
          printable_height: String(j.printable_height || '255'),
          nozzle_diameter: nozzle,
          gcode_flavor: String(j.gcode_flavor || 'klipper'),
          default_print_profile: String(j.default_print_profile || `0.20mm Standard @${name}`),
          default_filament_profile: defFil,
        });
      } catch (_) { /* 跳过损坏配置 */ }
    }
    break;
  }

  const priority = (n) => (n === DEFAULT_CREALITY_MACHINE ? 0 : (/sparkx|k2|k1|hi\b/i.test(n) ? 1 : 2));
  return Array.from(map.values()).sort((a, b) =>
    priority(a.name) - priority(b.name) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );
}

class CrealityConverter {
  constructor({ store } = {}) {
    this.store = store || null;
    this._lastPruneAt = 0;
  }

  cacheDir() {
    return path.join(corePaths.getDataDir(), 'creality-cache');
  }

  ensureCacheDir() {
    const dir = this.cacheDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  targetMachineName() {
    const s = (this.store && this.store.getSettings && this.store.getSettings()) || {};
    const v = s && s.u1 && s.u1.crealityMachine;
    return v ? String(v) : DEFAULT_CREALITY_MACHINE;
  }

  listMachines(crealityExePath) {
    return loadCrealityMachines(crealityExePath).map((m) => ({
      name: m.name,
      model: m.printer_model,
      area: Array.isArray(m.printable_area) ? m.printable_area[2] || '' : '',
      height: m.printable_height,
    }));
  }

  resolveMachineProfile(machineName, crealityExePath) {
    const list = loadCrealityMachines(crealityExePath);
    const target = machineName || this.targetMachineName();
    return list.find((m) => m.name === target)
      || list.find((m) => m.printer_model === target)
      || BUILTIN_MACHINES[DEFAULT_CREALITY_MACHINE];
  }

  cacheKeepDays() {
    const s = (this.store && this.store.getSettings && this.store.getSettings()) || {};
    const days = s && s.u1 && s.u1.cacheKeepDays;
    return Number.isFinite(days) ? days : 30;
  }

  cacheKey(srcPath, machineName) {
    let mtime = 0;
    let size = 0;
    try {
      const st = fs.statSync(srcPath);
      mtime = st.mtimeMs;
      size = st.size;
    } catch (_) { /* 不存在时由上层报错 */ }
    return sha1([path.resolve(srcPath), mtime, size, machineName || DEFAULT_CREALITY_MACHINE, 'creality-v2'].join('|')).slice(0, 16);
  }

  /** 按保留天数清理过期缓存（节流：每小时最多扫一次） */
  pruneExpiredCache() {
    const now = Date.now();
    if (now - this._lastPruneAt < 3600 * 1000) return;
    this._lastPruneAt = now;
    const days = this.cacheKeepDays();
    if (!(days > 0)) return;
    const cutoff = now - days * 86400 * 1000;
    let entries = [];
    try {
      entries = fs.readdirSync(this.cacheDir(), { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.3mf')) continue;
      const full = path.join(this.cacheDir(), ent.name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch (_) { /* 忽略占用文件 */ }
    }
  }

  /**
   * 剥离拓竹机型配置头并写入目标创想机型配置（默认 SPARKX i7 0.4 nozzle）。
   * 已是 Creality 工程的 .3mf 直接返回原路径。
   */
  convert(srcPath, opts = {}) {
    const abs = path.resolve(String(srcPath || ''));
    if (!abs || !fs.existsSync(abs)) {
      throw new Error('找不到源文件：' + abs);
    }

    const profile = this.resolveMachineProfile(opts.machineName, opts.crealityExePath);
    const dir = this.ensureCacheDir();
    const key = this.cacheKey(abs, profile.name);
    const base = safeFileName(path.basename(abs));
    const outPath = path.join(dir, `${base}-${key}-creality.3mf`);

    if (fs.existsSync(outPath)) {
      try {
        if (fs.statSync(outPath).size > 0) {
          this.pruneExpiredCache();
          return { outPath, cached: true, stripped: true, native: false, machine: profile.name };
        }
      } catch (_) { /* 重新生成 */ }
    }

    const zip = new AdmZip(abs);
    const entries = zip.getEntries();
    if (entries.some((e) => !e.isDirectory && CREALITY_CFG_RE.test(e.entryName))) {
      return { outPath: abs, cached: true, stripped: false, native: true, machine: profile.name };
    }

    const entry = entries.find((e) => !e.isDirectory && PROJECT_CFG_RE.test(e.entryName));
    if (!entry) {
      return { outPath: abs, cached: true, stripped: false, native: true, machine: profile.name };
    }

    let cfg = null;
    try {
      const raw = entry.getData().toString('utf8').replace(/^\uFEFF/, '');
      cfg = JSON.parse(raw);
    } catch (_) {
      return { outPath: abs, cached: true, stripped: false, native: true, machine: profile.name };
    }

    if (!isBambuConfig(cfg)) {
      return { outPath: abs, cached: true, stripped: false, native: true, machine: profile.name };
    }

    const cleaned = {};
    for (const [k, v] of Object.entries(cfg)) {
      if (!shouldStripKey(k)) cleaned[k] = v;
    }

    // 写入目标创想机型配置（参考 立方体i7测试.3mf 结构）
    const slotCount = Math.max(1, Array.isArray(cleaned.filament_colour) ? cleaned.filament_colour.length : 1);
    const baseFil = (profile.default_filament_profile && profile.default_filament_profile[0])
      || `Hyper PLA @${profile.name}`;
    cleaned.printer_model = profile.printer_model;
    cleaned.printer_settings_id = profile.name;
    cleaned.printer_variant = profile.printer_variant;
    cleaned.printable_area = profile.printable_area;
    cleaned.printable_height = profile.printable_height;
    cleaned.nozzle_diameter = profile.nozzle_diameter;
    cleaned.gcode_flavor = profile.gcode_flavor;
    cleaned.default_print_profile = profile.default_print_profile;
    cleaned.print_settings_id = profile.default_print_profile;
    cleaned.filament_settings_id = Array.from({ length: slotCount }, () => baseFil);

    zip.updateFile(entry.entryName, Buffer.from(JSON.stringify(cleaned, null, 4), 'utf8'));
    zip.addFile('Metadata/creality.config', Buffer.from(CREALITY_CFG_XML, 'utf8'));
    const tmpPath = outPath + '.tmp-' + process.pid;
    zip.writeZip(tmpPath);
    fs.renameSync(tmpPath, outPath);
    this.pruneExpiredCache();

    return { outPath, cached: false, stripped: true, native: false, machine: profile.name };
  }
}

CrealityConverter.DEFAULT_CREALITY_MACHINE = DEFAULT_CREALITY_MACHINE;
module.exports = CrealityConverter;
