'use strict';
/**
 * 本机切片软件（Bambu Studio / OrcaSlicer / Creality Print）耗材预设只读解析引擎。
 * 纯 Node 模块（不依赖 Electron），支持：
 *   1. 扫描本机切片软件 user 与 system 目录下的耗材预设 JSON；
 *   2. 递归展开 inherits 与 include 继承链（如 petg225 -> Bambu PETG Basic @BBL A2L 0.4 nozzle -> @base -> fdm_filament_pet -> fdm_filament_common）；
 *   3. 按卡片名称 / 材质 / 目标 3MF 机型与喷嘴智能匹配最合适的完整耗材参数集；
 *   4. 提供内置各主流材质（PLA / PETG / ABS / ASA / TPU / PC / PA）的完整物理与冷却参数基准兜底，
 *      确保将 PETG 等耗材卡导入原 PLA 3MF 时彻底洗掉原 PLA 的密度、粘接性、风扇、软化温度与 G-code 残留。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_PRESET_FILE_BYTES = 512 * 1024;
const MAX_INHERIT_DEPTH = 24;

/** 仅允许读写属于单槽耗材的配置键（严禁触碰工艺参数、打印机参数与模型涂色 filament_colour） */
const FILAMENT_SLOT_KEYS = new Set([
  'activate_air_filtration',
  'additional_cooling_fan_speed',
  'additional_fan_full_speed_layer',
  'chamber_temperatures',
  'circle_compensation_speed',
  'close_additional_fan_first_x_layers',
  'close_fan_the_first_x_layers',
  'complete_print_exhaust_fan_speed',
  'cool_plate_temp',
  'cool_plate_temp_initial_layer',
  'cooling_perimeter_transition_distance',
  'cooling_slowdown_logic',
  'counter_coef_1',
  'counter_coef_2',
  'counter_coef_3',
  'counter_limit_max',
  'counter_limit_min',
  'diameter_limit',
  'during_print_exhaust_fan_speed',
  'effect_plate_temp',
  'effect_plate_temp_initial_layer',
  'eng_plate_temp',
  'eng_plate_temp_initial_layer',
  'fan_cooling_layer_time',
  'fan_max_speed',
  'fan_min_speed',
  'filament_adaptive_volumetric_speed',
  'filament_adhesiveness_category',
  'filament_bridge_speed',
  'filament_change_length',
  'filament_change_length_nc',
  'filament_contact_safe',
  'filament_cooling_before_tower',
  'filament_cost',
  'filament_density',
  'filament_deretraction_speed',
  'filament_dev_chamber_drying_bed_temperature',
  'filament_dev_chamber_drying_time',
  'filament_dev_drying_cooling_temperature',
  'filament_diameter',
  'filament_emission_safe',
  'filament_enable_overhang_speed',
  'filament_end_gcode',
  'filament_extruder_compatibility',
  'filament_extruder_variant',
  'filament_flow_ratio',
  'filament_flush_temp',
  'filament_flush_temp_fast',
  'filament_flush_volumetric_speed',
  'filament_idle_travel_cooling_enabled',
  'filament_ingredients_safe',
  'filament_is_support',
  'filament_long_retractions_when_cut',
  'filament_long_retractions_when_ec',
  'filament_max_volumetric_speed',
  'filament_metal_stickiness',
  'filament_minimal_purge_on_wipe_tower',
  'filament_overhang_1_4_speed',
  'filament_overhang_2_4_speed',
  'filament_overhang_3_4_speed',
  'filament_overhang_4_4_speed',
  'filament_overhang_totally_speed',
  'filament_pre_cooling_temperature',
  'filament_pre_cooling_temperature_nc',
  'filament_pre_heating_enabled',
  'filament_preheat_temperature_delta',
  'filament_prime_tower_speed_factor_curve',
  'filament_prime_volume',
  'filament_prime_volume_nc',
  'filament_printable',
  'filament_ramming_travel_time',
  'filament_ramming_travel_time_nc',
  'filament_ramming_volumetric_speed',
  'filament_ramming_volumetric_speed_nc',
  'filament_retract_before_wipe',
  'filament_retract_length_nc',
  'filament_retract_length_toolchange',
  'filament_retract_restart_extra',
  'filament_retract_restart_extra_toolchange',
  'filament_retract_when_changing_layer',
  'filament_retraction_distances_when_cut',
  'filament_retraction_distances_when_ec',
  'filament_retraction_length',
  'filament_retraction_minimum_travel',
  'filament_retraction_speed',
  'filament_scarf_gap',
  'filament_scarf_height',
  'filament_scarf_length',
  'filament_scarf_seam_type',
  'filament_shrink',
  'filament_soluble',
  'filament_start_gcode',
  'filament_tower_interface_pre_extrusion_dist',
  'filament_tower_interface_pre_extrusion_length',
  'filament_tower_interface_print_temp',
  'filament_tower_interface_purge_volume',
  'filament_tower_ironing_area',
  'filament_type',
  'filament_velocity_adaptation_factor',
  'filament_vendor',
  'filament_wipe',
  'filament_wipe_distance',
  'filament_z_hop',
  'filament_z_hop_types',
  'fins_extrude_safe_temp',
  'first_x_layer_fan_speed',
  'full_fan_speed_layer',
  'hole_coef_1',
  'hole_coef_2',
  'hole_coef_3',
  'hole_limit_max',
  'hole_limit_min',
  'hot_plate_temp',
  'hot_plate_temp_initial_layer',
  'impact_strength_z',
  'long_retractions_when_ec',
  'no_slow_down_for_cooling_on_outwalls',
  'nozzle_temperature',
  'nozzle_temperature_initial_layer',
  'nozzle_temperature_range_high',
  'nozzle_temperature_range_low',
  'overhang_fan_speed',
  'overhang_fan_threshold',
  'override_process_overhang_speed',
  'pre_start_fan_time',
  'reduce_fan_stop_start_freq',
  'required_nozzle_HRC',
  'retraction_distances_when_ec',
  'slow_down_for_layer_cooling',
  'slow_down_layer_time',
  'slow_down_min_speed',
  'supertack_plate_temp',
  'supertack_plate_temp_initial_layer',
  'temperature_vitrification',
  'textured_plate_temp',
  'textured_plate_temp_initial_layer',
  'volumetric_speed_coefficients',
]);

/** 公共默认底座（对齐 Bambu Studio fdm_filament_common 核心键） */
const COMMON_BASE = {
  activate_air_filtration: '0',
  additional_cooling_fan_speed: '70',
  chamber_temperatures: '0',
  close_fan_the_first_x_layers: '1',
  complete_print_exhaust_fan_speed: '70',
  cool_plate_temp: '35',
  cool_plate_temp_initial_layer: '35',
  during_print_exhaust_fan_speed: '70',
  effect_plate_temp: '55',
  effect_plate_temp_initial_layer: '55',
  eng_plate_temp: '55',
  eng_plate_temp_initial_layer: '55',
  fan_cooling_layer_time: '100',
  fan_max_speed: '100',
  fan_min_speed: '100',
  filament_adhesiveness_category: '100',
  filament_cost: '20',
  filament_density: '1.24',
  filament_diameter: '1.75',
  filament_end_gcode: '; filament end gcode \n',
  filament_flow_ratio: '0.98',
  filament_is_support: '0',
  filament_max_volumetric_speed: '12',
  filament_metal_stickiness: 'None',
  filament_retraction_length: 'nil',
  filament_retraction_speed: 'nil',
  filament_shrink: '100%',
  filament_soluble: '0',
  filament_start_gcode: '; filament start gcode\n',
  filament_type: 'PLA',
  filament_vendor: 'Generic',
  filament_wipe: 'nil',
  filament_wipe_distance: 'nil',
  filament_z_hop: 'nil',
  filament_z_hop_types: 'nil',
  first_x_layer_fan_speed: '0',
  full_fan_speed_layer: '0',
  hot_plate_temp: '55',
  hot_plate_temp_initial_layer: '55',
  impact_strength_z: '13.8',
  no_slow_down_for_cooling_on_outwalls: '0',
  nozzle_temperature: '220',
  nozzle_temperature_initial_layer: '220',
  nozzle_temperature_range_high: '240',
  nozzle_temperature_range_low: '190',
  overhang_fan_speed: '100',
  overhang_fan_threshold: '50%',
  reduce_fan_stop_start_freq: '1',
  required_nozzle_HRC: '3',
  slow_down_for_layer_cooling: '1',
  slow_down_layer_time: '8',
  slow_down_min_speed: '20',
  supertack_plate_temp: '45',
  supertack_plate_temp_initial_layer: '45',
  temperature_vitrification: '45',
  textured_plate_temp: '55',
  textured_plate_temp_initial_layer: '55',
};

/** 内置主流材质完整物理与冷却基准表（对齐 Bambu Studio fdm_filament_* / Generic @base） */
const BUILTIN_MATERIAL_PROFILES = {
  PLA: {
    filamentId: 'GFL99',
    profile: {
      ...COMMON_BASE,
      filament_type: 'PLA',
      filament_density: '1.24',
      impact_strength_z: '13.8',
      filament_adhesiveness_category: '100',
      filament_metal_stickiness: 'None',
      temperature_vitrification: '45',
      filament_flow_ratio: '0.98',
      filament_max_volumetric_speed: '12',
      nozzle_temperature: '220',
      nozzle_temperature_initial_layer: '220',
      nozzle_temperature_range_low: '190',
      nozzle_temperature_range_high: '240',
      hot_plate_temp: '55',
      hot_plate_temp_initial_layer: '55',
      textured_plate_temp: '55',
      textured_plate_temp_initial_layer: '55',
      effect_plate_temp: '55',
      effect_plate_temp_initial_layer: '55',
      cool_plate_temp: '35',
      cool_plate_temp_initial_layer: '35',
      eng_plate_temp: '0',
      eng_plate_temp_initial_layer: '0',
      supertack_plate_temp: '45',
      supertack_plate_temp_initial_layer: '45',
      fan_min_speed: '100',
      fan_max_speed: '100',
      additional_cooling_fan_speed: '70',
      fan_cooling_layer_time: '100',
      slow_down_layer_time: '8',
      overhang_fan_speed: '100',
      overhang_fan_threshold: '50%',
    },
  },
  PETG: {
    filamentId: 'GFG99',
    profile: {
      ...COMMON_BASE,
      filament_type: 'PETG',
      filament_density: '1.27',
      impact_strength_z: '13.6',
      filament_adhesiveness_category: '300',
      filament_metal_stickiness: 'High',
      temperature_vitrification: '60',
      filament_flow_ratio: '0.95',
      filament_max_volumetric_speed: '12',
      nozzle_temperature: '250',
      nozzle_temperature_initial_layer: '250',
      nozzle_temperature_range_low: '220',
      nozzle_temperature_range_high: '270',
      cool_plate_temp: '0',
      cool_plate_temp_initial_layer: '0',
      eng_plate_temp: '70',
      eng_plate_temp_initial_layer: '70',
      hot_plate_temp: '70',
      hot_plate_temp_initial_layer: '70',
      textured_plate_temp: '70',
      textured_plate_temp_initial_layer: '70',
      effect_plate_temp: '70',
      effect_plate_temp_initial_layer: '70',
      supertack_plate_temp: '65',
      supertack_plate_temp_initial_layer: '65',
      fan_min_speed: '30',
      fan_max_speed: '60',
      additional_cooling_fan_speed: '0',
      fan_cooling_layer_time: '30',
      slow_down_layer_time: '12',
      slow_down_min_speed: '20',
      overhang_fan_speed: '90',
      overhang_fan_threshold: '10%',
      close_fan_the_first_x_layers: '3',
      filament_z_hop_types: 'Spiral Lift',
    },
  },
  ABS: {
    filamentId: 'GFB99',
    profile: {
      ...COMMON_BASE,
      filament_type: 'ABS',
      filament_density: '1.05',
      impact_strength_z: '12.5',
      filament_adhesiveness_category: '400',
      filament_metal_stickiness: 'None',
      temperature_vitrification: '90',
      filament_flow_ratio: '0.95',
      filament_max_volumetric_speed: '12',
      nozzle_temperature: '270',
      nozzle_temperature_initial_layer: '270',
      nozzle_temperature_range_low: '240',
      nozzle_temperature_range_high: '280',
      cool_plate_temp: '0',
      cool_plate_temp_initial_layer: '0',
      eng_plate_temp: '90',
      eng_plate_temp_initial_layer: '90',
      hot_plate_temp: '90',
      hot_plate_temp_initial_layer: '90',
      textured_plate_temp: '90',
      textured_plate_temp_initial_layer: '90',
      effect_plate_temp: '90',
      effect_plate_temp_initial_layer: '90',
      supertack_plate_temp: '0',
      supertack_plate_temp_initial_layer: '0',
      fan_min_speed: '10',
      fan_max_speed: '40',
      additional_cooling_fan_speed: '0',
      fan_cooling_layer_time: '30',
      slow_down_layer_time: '6',
      overhang_fan_speed: '80',
      overhang_fan_threshold: '25%',
      close_fan_the_first_x_layers: '3',
    },
  },
  ASA: {
    filamentId: 'GFB98',
    profile: {
      ...COMMON_BASE,
      filament_type: 'ASA',
      filament_density: '1.07',
      impact_strength_z: '12.5',
      filament_adhesiveness_category: '400',
      filament_metal_stickiness: 'None',
      temperature_vitrification: '95',
      filament_flow_ratio: '0.95',
      filament_max_volumetric_speed: '12',
      nozzle_temperature: '260',
      nozzle_temperature_initial_layer: '260',
      nozzle_temperature_range_low: '240',
      nozzle_temperature_range_high: '280',
      cool_plate_temp: '0',
      cool_plate_temp_initial_layer: '0',
      eng_plate_temp: '100',
      eng_plate_temp_initial_layer: '100',
      hot_plate_temp: '100',
      hot_plate_temp_initial_layer: '100',
      textured_plate_temp: '100',
      textured_plate_temp_initial_layer: '100',
      effect_plate_temp: '100',
      effect_plate_temp_initial_layer: '100',
      supertack_plate_temp: '0',
      supertack_plate_temp_initial_layer: '0',
      fan_min_speed: '10',
      fan_max_speed: '30',
      additional_cooling_fan_speed: '0',
      fan_cooling_layer_time: '30',
      slow_down_layer_time: '6',
      overhang_fan_speed: '80',
      overhang_fan_threshold: '25%',
      close_fan_the_first_x_layers: '3',
    },
  },
  TPU: {
    filamentId: 'GFU99',
    profile: {
      ...COMMON_BASE,
      filament_type: 'TPU',
      filament_density: '1.22',
      impact_strength_z: '20',
      filament_adhesiveness_category: '500',
      filament_metal_stickiness: 'None',
      temperature_vitrification: '45',
      filament_flow_ratio: '1',
      filament_max_volumetric_speed: '3.2',
      nozzle_temperature: '230',
      nozzle_temperature_initial_layer: '230',
      nozzle_temperature_range_low: '200',
      nozzle_temperature_range_high: '250',
      cool_plate_temp: '35',
      cool_plate_temp_initial_layer: '35',
      eng_plate_temp: '35',
      eng_plate_temp_initial_layer: '35',
      hot_plate_temp: '35',
      hot_plate_temp_initial_layer: '35',
      textured_plate_temp: '35',
      textured_plate_temp_initial_layer: '35',
      effect_plate_temp: '35',
      effect_plate_temp_initial_layer: '35',
      supertack_plate_temp: '0',
      supertack_plate_temp_initial_layer: '0',
      fan_min_speed: '60',
      fan_max_speed: '80',
      additional_cooling_fan_speed: '0',
      fan_cooling_layer_time: '60',
      slow_down_layer_time: '8',
      overhang_fan_speed: '100',
      overhang_fan_threshold: '50%',
      close_fan_the_first_x_layers: '1',
    },
  },
  PC: {
    filamentId: 'GFC99',
    profile: {
      ...COMMON_BASE,
      filament_type: 'PC',
      filament_density: '1.2',
      impact_strength_z: '14',
      filament_adhesiveness_category: '400',
      filament_metal_stickiness: 'None',
      temperature_vitrification: '110',
      filament_flow_ratio: '0.95',
      filament_max_volumetric_speed: '12',
      nozzle_temperature: '270',
      nozzle_temperature_initial_layer: '270',
      nozzle_temperature_range_low: '250',
      nozzle_temperature_range_high: '300',
      cool_plate_temp: '0',
      cool_plate_temp_initial_layer: '0',
      eng_plate_temp: '100',
      eng_plate_temp_initial_layer: '100',
      hot_plate_temp: '100',
      hot_plate_temp_initial_layer: '100',
      textured_plate_temp: '100',
      textured_plate_temp_initial_layer: '100',
      effect_plate_temp: '100',
      effect_plate_temp_initial_layer: '100',
      supertack_plate_temp: '0',
      supertack_plate_temp_initial_layer: '0',
      fan_min_speed: '0',
      fan_max_speed: '30',
      additional_cooling_fan_speed: '0',
      fan_cooling_layer_time: '20',
      slow_down_layer_time: '6',
      overhang_fan_speed: '60',
      close_fan_the_first_x_layers: '3',
    },
  },
  PA: {
    filamentId: 'GFN99',
    profile: {
      ...COMMON_BASE,
      filament_type: 'PA',
      filament_density: '1.14',
      impact_strength_z: '14',
      filament_adhesiveness_category: '400',
      filament_metal_stickiness: 'None',
      temperature_vitrification: '80',
      filament_flow_ratio: '0.95',
      filament_max_volumetric_speed: '8',
      nozzle_temperature: '280',
      nozzle_temperature_initial_layer: '280',
      nozzle_temperature_range_low: '260',
      nozzle_temperature_range_high: '300',
      cool_plate_temp: '0',
      cool_plate_temp_initial_layer: '0',
      eng_plate_temp: '100',
      eng_plate_temp_initial_layer: '100',
      hot_plate_temp: '100',
      hot_plate_temp_initial_layer: '100',
      textured_plate_temp: '100',
      textured_plate_temp_initial_layer: '100',
      effect_plate_temp: '100',
      effect_plate_temp_initial_layer: '100',
      supertack_plate_temp: '0',
      supertack_plate_temp_initial_layer: '0',
      fan_min_speed: '0',
      fan_max_speed: '30',
      additional_cooling_fan_speed: '0',
      fan_cooling_layer_time: '20',
      slow_down_layer_time: '6',
      overhang_fan_speed: '60',
      close_fan_the_first_x_layers: '3',
      required_nozzle_HRC: '50',
    },
  },
};

function normalizeMaterialFamily(filamentType, name = '') {
  const s = (String(filamentType || '') + ' ' + String(name || '')).toUpperCase();
  if (s.includes('PETG') || s.includes('PET-G') || /\bPET\b/.test(s)) return 'PETG';
  if (s.includes('ASA')) return 'ASA';
  if (s.includes('ABS')) return 'ABS';
  if (s.includes('TPU') || s.includes('TPE')) return 'TPU';
  if (s.includes('PA-CF') || s.includes('PAHT') || /\bPA6?\b|\bPA12\b|NYLON|尼龙/.test(s)) return 'PA';
  if (/\bPC\b|POLYCARBONATE/.test(s)) return 'PC';
  return 'PLA';
}

function getBuiltinMaterialBaseline(filamentType, name = '') {
  const fam = normalizeMaterialFamily(filamentType, name);
  const hit = BUILTIN_MATERIAL_PROFILES[fam] || BUILTIN_MATERIAL_PROFILES.PLA;
  return {
    family: fam,
    filamentId: hit.filamentId,
    profile: { ...hit.profile },
  };
}

function getDefaultSlicerRoots() {
  const out = [];
  const home = os.homedir();
  const appData = process.env.APPDATA || (process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support')
    : path.join(home, '.config'));

  const candidates = [
    { id: 'bambu', label: 'Bambu Studio', dir: path.join(appData, 'BambuStudio') },
    { id: 'orca', label: 'OrcaSlicer', dir: path.join(appData, 'OrcaSlicer') },
    { id: 'creality', label: 'Creality Print', dir: path.join(appData, 'Creality', 'Creality Print', '6.0') },
    { id: 'creality5', label: 'Creality Print', dir: path.join(appData, 'Creality', 'Creality Print', '5.0') },
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c.dir) && fs.statSync(c.dir).isDirectory()) out.push(c);
    } catch (_) { /* ignore */ }
  }
  return out;
}

function walkJsonFiles(dir, out = [], depth = 0) {
  if (depth > 5) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (_) { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonFiles(full, out, depth + 1);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.json')) {
      out.push(full);
    }
  }
  return out;
}

function readPresetJsonSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_PRESET_FILE_BYTES) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const obj = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    return { json: obj, mtimeMs: st.mtimeMs || 0 };
  } catch (_) {
    return null;
  }
}

function extractScalar(val) {
  if (Array.isArray(val)) return val.length ? (val[0] == null ? '' : String(val[0])) : '';
  return val == null ? '' : String(val);
}

/** 扫描单个切片软件根目录的 system + user 耗材预设，构建索引 */
function buildRootIndex(rootObj) {
  const byName = new Map();       // exact name -> entry
  const byNameLower = new Map();  // lower name -> entry (user preferred over system)
  const userEntries = [];
  const systemEntries = [];

  const register = (filePath, scope) => {
    const parsed = readPresetJsonSafe(filePath);
    if (!parsed) return;
    const j = parsed.json;
    const type = String(j.type || '').toLowerCase();
    // user 目录下部分文件省略了 "type": "filament"，仅依靠 filament_settings_id / inherits 识别
    if (type && type !== 'filament') return;
    const name = String(j.name || extractScalar(j.filament_settings_id) || path.basename(filePath, '.json')).trim();
    if (!name) return;
    const entry = {
      name,
      scope, // 'user' | 'system'
      slicerId: rootObj.id || 'slicer',
      slicerLabel: rootObj.label || 'Slicer',
      filePath,
      mtimeMs: parsed.mtimeMs,
      json: j,
    };
    const low = name.toLowerCase();
    if (scope === 'user') {
      userEntries.push(entry);
      const prev = byNameLower.get(low);
      if (!prev || prev.scope !== 'user' || entry.mtimeMs >= prev.mtimeMs) {
        byName.set(name, entry);
        byNameLower.set(low, entry);
      }
    } else {
      systemEntries.push(entry);
      if (!byName.has(name)) byName.set(name, entry);
      if (!byNameLower.has(low)) byNameLower.set(low, entry);
    }
  };

  // 1) system/*/filament/**/*.json
  const sysDir = path.join(rootObj.dir, 'system');
  try {
    if (fs.existsSync(sysDir)) {
      for (const vendorEnt of fs.readdirSync(sysDir, { withFileTypes: true })) {
        if (!vendorEnt.isDirectory()) continue;
        const filDir = path.join(sysDir, vendorEnt.name, 'filament');
        if (!fs.existsSync(filDir)) continue;
        for (const f of walkJsonFiles(filDir)) register(f, 'system');
      }
    }
  } catch (_) { /* ignore */ }

  // 2) user/*/filament/**/*.json
  const userDir = path.join(rootObj.dir, 'user');
  try {
    if (fs.existsSync(userDir)) {
      for (const uidEnt of fs.readdirSync(userDir, { withFileTypes: true })) {
        if (!uidEnt.isDirectory()) continue;
        const filDir = path.join(userDir, uidEnt.name, 'filament');
        if (!fs.existsSync(filDir)) continue;
        for (const f of walkJsonFiles(filDir)) register(f, 'user');
      }
    }
  } catch (_) { /* ignore */ }

  return { root: rootObj, byName, byNameLower, userEntries, systemEntries };
}

/** 递归展开单个预设的完整 inherits + include 继承链（与 Bambu Studio C++ 顺序一致：common → include 模板 → 材质/品牌基类 → 机型变体 → 用户覆盖） */
function resolvePresetEntry(entry, idx, visited = new Set(), depth = 0) {
  if (!entry || !entry.json || depth > MAX_INHERIT_DEPTH) {
    return { profile: {}, filamentId: '', settingId: '', inheritsChain: [] };
  }
  // 收集从最顶层祖先到当前预设的完整链路
  const chain = [];
  const seenChain = new Set(visited);
  let cur = entry;
  while (cur && cur.json && chain.length <= MAX_INHERIT_DEPTH) {
    const vk = cur.scope + ':' + cur.name.toLowerCase();
    if (seenChain.has(vk)) break;
    seenChain.add(vk);
    chain.unshift(cur);
    const parentName = typeof cur.json.inherits === 'string' ? cur.json.inherits.trim() : '';
    if (!parentName) break;
    let parent = idx.byName.get(parentName) || idx.byNameLower.get(parentName.toLowerCase());
    if (parent && parent === cur) {
      parent = idx.systemEntries.find((s) => s.name.toLowerCase() === parentName.toLowerCase()) || null;
    }
    cur = parent || null;
  }

  const merged = {};
  let filamentId = '';
  let settingId = '';
  const inheritsChain = chain.slice(0, -1).map((x) => x.name);

  // 1) 若链首是 fdm_filament_common，先铺公共底盘
  const startIdx = (chain[0] && chain[0].name.toLowerCase() === 'fdm_filament_common') ? 1 : 0;
  if (startIdx === 1) {
    for (const [k, v] of Object.entries(chain[0].json)) {
      if (FILAMENT_SLOT_KEYS.has(k) && v !== undefined && v !== null) merged[k] = extractScalar(v);
    }
  }

  // 2) 再叠加链路中任意节点声明的 include 模板（如 fdm_filament_template_direct_dual_e3d）
  const appliedIncludes = new Set();
  for (const node of chain) {
    if (!Array.isArray(node.json.include)) continue;
    for (const incName of node.json.include) {
      const incStr = String(incName || '').trim();
      if (!incStr || appliedIncludes.has(incStr.toLowerCase())) continue;
      appliedIncludes.add(incStr.toLowerCase());
      const incEntry = idx.byName.get(incStr) || idx.byNameLower.get(incStr.toLowerCase());
      if (!incEntry || !incEntry.json) continue;
      for (const [k, v] of Object.entries(incEntry.json)) {
        if (FILAMENT_SLOT_KEYS.has(k) && v !== undefined && v !== null) merged[k] = extractScalar(v);
      }
    }
  }

  // 3) 按从父到子顺序依次覆写（材质基类 → 品牌 @base → 机型变体 → 用户预设）
  for (let i = startIdx; i < chain.length; i++) {
    const j = chain[i].json;
    if (typeof j.filament_id === 'string' && j.filament_id.trim()) filamentId = j.filament_id.trim();
    if (typeof j.setting_id === 'string' && j.setting_id.trim()) settingId = j.setting_id.trim();
    for (const [k, v] of Object.entries(j)) {
      if (!FILAMENT_SLOT_KEYS.has(k) || v === undefined || v === null) continue;
      merged[k] = extractScalar(v);
    }
  }

  return { profile: merged, filamentId, settingId, inheritsChain };
}

/** 归一化拓竹/Orca 机型代号（如 "Bambu Lab P2S" -> "P2S", "Bambu PETG Basic @BBL A2L 0.4 nozzle" -> "A2L"） */
function normalizePrinterModelTag(raw) {
  const s = String(raw || '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const atM = /@BBL\s+([A-Z0-9-]+(?:\s+MINI)?)/i.exec(s);
  const src = atM
    ? atM[1].trim()
    : s.replace(/^BAMBU\s*LAB\s*/i, '').replace(/\d+(?:\.\d+)?\s*NOZZLE.*$/i, '').trim();
  if (!src) return '';
  if (/^A1\s*MINI$|^A1M$/i.test(src)) return 'A1M';
  if (/^X1[\s-]*CARBON$|^X1C$/i.test(src)) return 'X1C';
  const tok = /^([A-Z0-9]+)/.exec(src);
  return tok ? tok[1] : '';
}

/** 提取预设所属机型代号（优先 inherits，再看 compatible_printers 与 name） */
function extractPresetModelTag(entry) {
  if (!entry || !entry.json) return '';
  const j = entry.json;
  const fromInh = normalizePrinterModelTag(j.inherits);
  if (fromInh) return fromInh;
  if (Array.isArray(j.compatible_printers) && j.compatible_printers[0]) {
    const fromCompat = normalizePrinterModelTag(j.compatible_printers[0]);
    if (fromCompat) return fromCompat;
  }
  return normalizePrinterModelTag(entry.name);
}

/** 提取用户预设 JSON 自身显式改动的单槽耗材键值（跳过与目标机型硬件绑定的 extruder_variant） */
function extractUserOwnOverrides(entry) {
  const out = {};
  if (!entry || !entry.json) return out;
  for (const [k, v] of Object.entries(entry.json)) {
    if (!FILAMENT_SLOT_KEYS.has(k)) continue;
    if (k === 'filament_extruder_variant') continue;
    if (v === undefined || v === null) continue;
    out[k] = extractScalar(v);
  }
  return out;
}

/** 在指定切片索引中，按同系列前缀（如 "Bambu PETG Basic"）查找目标机型+喷嘴的原生系统预设 */
function findTargetModelSystemPreset(idx, familyPrefix, targetModelTag, targetNozzle) {
  if (!idx || !familyPrefix || !targetModelTag) return null;
  const prefix = String(familyPrefix).trim();
  const nozzle = String(targetNozzle || '0.4').trim();
  const exactCandidates = [
    `${prefix} @BBL ${targetModelTag} ${nozzle} nozzle`,
    `${prefix} @BBL ${targetModelTag}`,
  ];
  for (const cand of exactCandidates) {
    const hit = idx.byName.get(cand) || idx.byNameLower.get(cand.toLowerCase());
    if (hit && hit.scope === 'system') return hit;
  }
  return null;
}

/** 轻量 8 秒缓存，避免高频导入/界面打开时重复扫盘 */
let cachedIndices = null;
let cachedAt = 0;

function getIndices(roots) {
  if (Array.isArray(roots)) {
    return roots.map((r) => buildRootIndex(typeof r === 'string' ? { id: 'custom', label: 'Slicer', dir: r } : r));
  }
  const now = Date.now();
  if (cachedIndices && now - cachedAt < 8000) return cachedIndices;
  cachedIndices = getDefaultSlicerRoots().map(buildRootIndex);
  cachedAt = now;
  return cachedIndices;
}

function clearSlicerPresetCache() {
  cachedIndices = null;
  cachedAt = 0;
}

/** 将展开后的完整耗材参数转为 PrintShelf 耗材卡摘要字段 */
function resolvedProfileToCardSummary(entry, resolved) {
  const p = resolved.profile || {};
  const filType = p.filament_type || normalizeMaterialFamily('', entry.name);
  const nozzle = p.nozzle_temperature || '';
  const bed = p.textured_plate_temp || p.hot_plate_temp || p.cool_plate_temp || p.eng_plate_temp || '';
  const retParts = [];
  if (p.filament_retraction_length && p.filament_retraction_length !== 'nil') {
    retParts.push(p.filament_retraction_length + ' mm');
  }
  if (p.filament_retraction_speed && p.filament_retraction_speed !== 'nil') {
    retParts.push(p.filament_retraction_speed + ' mm/s');
  }
  const cost = Number(p.filament_cost);
  return {
    id: `${entry.slicerId}:${entry.name}`,
    name: entry.name,
    slicer: entry.slicerLabel,
    slicerId: entry.slicerId,
    scope: entry.scope,
    inherits: typeof entry.json.inherits === 'string' ? entry.json.inherits : '',
    filamentId: resolved.filamentId || '',
    brand: p.filament_vendor || '其他 / 自定义',
    filamentType: filType,
    nozzleTemp: nozzle,
    bedTemp: bed,
    flowRatio: p.filament_flow_ratio || '',
    maxVolumetricSpeed: p.filament_max_volumetric_speed || '',
    retraction: retParts.join(' / '),
    pricePerKg: Number.isFinite(cost) && cost > 0 ? cost : 0,
    mtimeMs: entry.mtimeMs || 0,
    rawFilamentProfile: { ...p },
  };
}

/** 列出本机所有切片软件中的用户自定义耗材预设（供 UI「从本机切片预设导入」挑选） */
function listUserFilamentPresets({ roots } = {}) {
  const indices = getIndices(roots);
  const out = [];
  const seen = new Set();
  for (const idx of indices) {
    const sorted = idx.userEntries.slice().sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    for (const entry of sorted) {
      const key = entry.slicerId + '|' + entry.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const resolved = resolvePresetEntry(entry, idx);
      out.push(resolvedProfileToCardSummary(entry, resolved));
    }
  }
  out.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return out;
}

/** 按材质 + 品牌 + 目标机型/喷嘴从本机系统预设挑选最贴近的基准（用于云端卡片或未命中同名预设时） */
function findBestSystemMaterialPreset(indices, { filamentType, brand, targetPrinterModel, targetNozzle }) {
  const fam = normalizeMaterialFamily(filamentType);
  const brandLow = String(brand || '').toLowerCase();
  const isBambuBrand = brandLow.includes('bambu') || brandLow.includes('拓竹');
  const modelToken = String(targetPrinterModel || '')
    .replace(/bambu\s*lab\s*/i, '')
    .replace(/\d+(?:\.\d+)?\s*nozzle/i, '')
    .trim()
    .toUpperCase();
  const nozzleStr = String(targetNozzle || '0.4').trim();

  let best = null;
  let bestScore = -1;

  for (const idx of indices) {
    for (const entry of idx.systemEntries) {
      const nameU = entry.name.toUpperCase();
      // 跳过纯抽象模板（如 fdm_filament_template_*）和非目标材质
      if (nameU.startsWith('FDM_FILAMENT_TEMPLATE')) continue;
      const isGenericOrBambu = nameU.startsWith('GENERIC ') || nameU.startsWith('BAMBU ') || nameU.startsWith('FDM_FILAMENT_');
      if (!isGenericOrBambu) continue;
      const entryFam = normalizeMaterialFamily(extractScalar(entry.json.filament_type), entry.name);
      if (entryFam !== fam) continue;
      // 跳过特殊子料（CF / GF / Support / Translucent / Silk / Matte）除非卡片名称明确要求
      if (/SUPPORT|CF|GF|TRANSLUCENT|SILK|MATTE|AERO|GLOW|WOOD|MARBLE|SPARKLE|METAL|GALAXY/i.test(entry.name)) {
        continue;
      }

      let score = 0;
      if (entry.json.instantiation === 'true') score += 30;
      if (isBambuBrand && nameU.startsWith('BAMBU ' + fam + ' BASIC')) score += 45;
      else if (isBambuBrand && nameU.startsWith('BAMBU ' + fam)) score += 35;
      else if (!isBambuBrand && nameU.startsWith('GENERIC ' + fam)) score += 40;
      else if (nameU.startsWith('BAMBU ' + fam + ' BASIC')) score += 25;
      else if (nameU.startsWith('GENERIC ' + fam)) score += 20;

      if (modelToken && nameU.includes('@BBL ' + modelToken)) score += 30;
      if (nozzleStr && nameU.includes(nozzleStr + ' NOZZLE')) score += 15;
      else if (nozzleStr === '0.4' && !/\d\.\d\s*NOZZLE/.test(nameU) && nameU.includes('@BBL ')) score += 10;
      if (nameU.endsWith('@BASE')) score += 5;

      if (score > bestScore) {
        bestScore = score;
        best = { entry, idx };
      }
    }
  }

  if (!best) return null;
  const resolved = resolvePresetEntry(best.entry, best.idx);
  return {
    source: 'slicer-system-material',
    presetName: best.entry.name,
    slicer: best.entry.slicerLabel,
    inherits: typeof best.entry.json.inherits === 'string' ? best.entry.json.inherits : '',
    filamentId: resolved.filamentId || getBuiltinMaterialBaseline(fam).filamentId,
    profile: { ...getBuiltinMaterialBaseline(fam).profile, ...resolved.profile },
  };
}

/**
 * 为一张耗材卡解析「完整底层耗材参数集」（三层策略）：
 *   1. 若本机切片软件存在同名用户预设（或系统预设），展开完整继承链，返回 source='slicer-user' / 'slicer-system'；
 *   2. 否则查找本机切片软件对应材质（PETG/ABS/TPU/PLA...）与目标机型的系统基准预设；
 *   3. 否则退回内置完整材质基准表（BUILTIN_MATERIAL_PROFILES），绝不残留目标 3MF 的旧 PLA 参数！
 */
function resolveFilamentBaseForCard(card, { targetPrinterModel = '', targetNozzle = '0.4', roots } = {}) {
  const indices = getIndices(roots);
  const candidates = [];
  if (card && card.slicerPresetName) candidates.push(String(card.slicerPresetName).trim());
  if (card && card.name) candidates.push(String(card.name).trim());

  // 1) 精确命中本机切片软件用户/系统同名预设
  const targetModelTag = normalizePrinterModelTag(targetPrinterModel);
  for (const cand of candidates) {
    if (!cand) continue;
    const low = cand.toLowerCase();
    for (const idx of indices) {
      const hit = idx.byName.get(cand) || idx.byNameLower.get(low);
      if (hit) {
        const resolved = resolvePresetEntry(hit, idx);
        const fam = normalizeMaterialFamily(resolved.profile.filament_type || (card && card.filamentType), hit.name);
        const builtin = getBuiltinMaterialBaseline(fam);
        const presetModelTag = extractPresetModelTag(hit);

        // 方案 A · 智能跨机型换底座：
        // 若命中用户预设属于机型 A（如 A2L），而目标 3MF 是机型 B（如 P2S），
        // 自动切换为机型 B 的同系列原生系统底座（如 Bambu PETG Basic @BBL P2S 0.4 nozzle），
        // 仅叠加用户在该预设 JSON 里真正手动改动的项（如温度），避免把 A2L 的切料回抽/冲刷/体积速硬搬到 P2S。
        if (hit.scope === 'user' && targetModelTag && presetModelTag && targetModelTag !== presetModelTag) {
          const inhStr = typeof hit.json.inherits === 'string' ? hit.json.inherits.trim() : '';
          const familyPrefix = inhStr.includes('@') ? inhStr.split('@')[0].trim() : '';
          let targetSys = findTargetModelSystemPreset(idx, familyPrefix, targetModelTag, targetNozzle);
          let targetSysResolved = null;
          let targetSysMeta = null;
          if (targetSys) {
            targetSysResolved = resolvePresetEntry(targetSys, idx);
            targetSysMeta = {
              presetName: targetSys.name,
              slicer: targetSys.slicerLabel,
              filamentId: targetSysResolved.filamentId || resolved.filamentId || builtin.filamentId,
              profile: { ...builtin.profile, ...targetSysResolved.profile },
              resolvedExactProfile: { ...targetSysResolved.profile },
            };
          } else {
            const fallbackSys = findBestSystemMaterialPreset([idx], {
              filamentType: fam,
              brand: resolved.profile.filament_vendor || (card && card.brand),
              targetPrinterModel,
              targetNozzle,
            });
            if (fallbackSys) {
              targetSysMeta = {
                presetName: fallbackSys.presetName,
                slicer: fallbackSys.slicer,
                filamentId: fallbackSys.filamentId || builtin.filamentId,
                profile: fallbackSys.profile,
                resolvedExactProfile: { ...fallbackSys.profile },
              };
            }
          }
          if (targetSysMeta) {
            const userOwnOverrides = extractUserOwnOverrides(hit);
            return {
              source: 'slicer-rebased',
              exactPresetMatch: false,
              rebasedCrossPrinter: true,
              sourcePresetName: hit.name,
              sourceModelTag: presetModelTag,
              targetModelTag,
              presetName: targetSysMeta.presetName,
              slicer: targetSysMeta.slicer,
              inherits: '',
              filamentId: targetSysMeta.filamentId,
              profile: targetSysMeta.profile,
              resolvedExactProfile: targetSysMeta.resolvedExactProfile,
              sourceResolvedProfile: { ...resolved.profile },
              userOwnOverrides,
            };
          }
        }

        // 同机型（或无跨机型差异）：1:1 完整替换原预设，零标橙、无 * 号
        return {
          source: hit.scope === 'user' ? 'slicer-user' : 'slicer-system',
          exactPresetMatch: true,
          rebasedCrossPrinter: false,
          sourcePresetName: hit.name,
          sourceModelTag: presetModelTag,
          targetModelTag,
          presetName: hit.name,
          slicer: hit.slicerLabel,
          inherits: typeof hit.json.inherits === 'string' ? hit.json.inherits : '',
          filamentId: resolved.filamentId || builtin.filamentId,
          profile: { ...builtin.profile, ...resolved.profile },
          resolvedExactProfile: { ...resolved.profile },
          sourceResolvedProfile: { ...resolved.profile },
          userOwnOverrides: null,
        };
      }
    }
  }

  // 2) 未命中同名预设：按材质 + 品牌 + 目标机型匹配本机系统材质基准
  const sysHit = findBestSystemMaterialPreset(indices, {
    filamentType: card && card.filamentType,
    brand: card && card.brand,
    targetPrinterModel,
    targetNozzle,
  });
  if (sysHit) {
    return { ...sysHit, exactPresetMatch: false, resolvedExactProfile: null };
  }

  // 3) 最终兜底：内置完整材质基准表
  const builtin = getBuiltinMaterialBaseline(card && card.filamentType, card && card.name);
  return {
    source: 'builtin-material',
    exactPresetMatch: false,
    presetName: `Generic ${builtin.family}`,
    slicer: '',
    inherits: '',
    filamentId: builtin.filamentId,
    profile: { ...builtin.profile },
    resolvedExactProfile: null,
  };
}

/** 过滤并净化一个耗材参数快照对象（只保留合法单槽耗材键，防止污染工艺/涂色或超大字符串） */
function sanitizeFilamentProfile(rawObj) {
  const out = {};
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(rawObj)) {
    if (!FILAMENT_SLOT_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    const s = extractScalar(v).trim();
    if (s === '') {
      if (k === 'filament_start_gcode' || k === 'filament_end_gcode') out[k] = '';
      continue;
    }
    const maxLen = (k === 'filament_start_gcode' || k === 'filament_end_gcode') ? 1600 : 120;
    out[k] = s.slice(0, maxLen);
    if (++count >= 140) break;
  }
  return out;
}

module.exports = {
  FILAMENT_SLOT_KEYS,
  BUILTIN_MATERIAL_PROFILES,
  normalizeMaterialFamily,
  normalizePrinterModelTag,
  getBuiltinMaterialBaseline,
  getDefaultSlicerRoots,
  listUserFilamentPresets,
  resolveFilamentBaseForCard,
  sanitizeFilamentProfile,
  clearSlicerPresetCache,
};
