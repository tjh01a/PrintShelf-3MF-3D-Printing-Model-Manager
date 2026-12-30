'use strict';
/**
 * 创意工坊 · 3MF 工艺预设差异提取器（纯 Node，禁止 require('electron')）。
 *
 * 设计核心（对齐 Bambu Studio / OrcaSlicer / 快造 Orca / 创想三维）：
 *   1. 只读取 Metadata/project_settings.config（几十 KB JSON），绝不解压几百 MB 3D 网格。
 *   2. 玩家一般在 0.20mm Standard 默认参数下微调，优先读取 different_settings_to_system[0]
 *      精准拿到玩家修改过的键；若文件未携带该字段，则与内置 0.20mm Standard 基线做差集。
 *      未改动的默认参数一律不展示，卡片干净直观。
 *   3. 支持反向导出标准切片软件用户工艺预设 JSON（可直接导入 Bambu / Orca）。
 */
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const {
  FILAMENT_SLOT_KEYS,
  normalizeMaterialFamily,
  getBuiltinMaterialBaseline,
  resolveFilamentBaseForCard,
  sanitizeFilamentProfile,
} = require('./slicer-presets');

const MAX_CONFIG_BYTES = 16 * 1024 * 1024;
const MAX_THUMB_BYTES = 16 * 1024 * 1024;
const MAX_3MF_FILE_BYTES = 400 * 1024 * 1024;
const SAFE_CONFIG_KEY_RE = /^[A-Za-z0-9_]{1,80}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const GROUP_LABELS = {
  quality: '质量',
  strength: '强度',
  speed: '速度',
  support: '支撑',
  other: '其他',
};

/** 常见枚举值中文翻译（未命中的保留原值） */
const VALUE_LABELS = {
  // 填充图案
  gyroid: '螺旋体',
  grid: '网格',
  rectilinear: '直线',
  'rectilinear-grid': '直线网格',
  rectilinear_interlaced: '直线交错',
  alignedrectilinear: '对齐直线',
  'zig-zag': '之字形',
  triangles: '三角形',
  trihexagon: '三六边形',
  cubic: '立方体',
  adaptivecubic: '自适应立方体',
  supportcubic: '支撑立方体',
  lightning: '闪电',
  crosshatch: '交叉网格',
  honeycomb: '蜂窝',
  '3dhoneycomb': '3D 蜂窝',
  concentric: '同心圆',
  hilbertcurve: '希尔伯特曲线',
  archimedeanchords: '阿基米德弦',
  octagramspiral: '八角螺旋',
  monotonic: '单调线条',
  monotonicline: '单调线',
  monotoniczigzags: '单调之字形',
  // 接缝位置与绒毛
  aligned: '对齐',
  nearest: '最近',
  back: '背面',
  random: '随机',
  none: '关闭',
  contour: '轮廓',
  contour_and_hole: '轮廓和孔洞',
  all_walls: '所有墙',
  // 墙体顺序
  'inner wall/outer wall': '先内墙后外墙',
  'outer wall/inner wall': '先外墙后内墙',
  'inner/outer/inner wall': '内/外/内墙',
  // 支撑类型与风格
  'normal(auto)': '普通(自动)',
  'normal(manual)': '普通(手动)',
  'tree(auto)': '树状(自动)',
  'tree(manual)': '树状(手动)',
  default: '默认',
  auto: '自动',
  organic: '有机树状',
  tree_slim: '纤细树状',
  tree_strong: '强力树状',
  tree_hybrid: '混合树状',
  snug: '紧贴',
  // 裙边
  auto_brim: '自动裙边',
  no_brim: '无裙边',
  outer_only: '仅外裙边',
  inner_only: '仅内裙边',
  outer_and_inner: '内外裙边',
  // 熨烫
  no_ironing: '无熨烫',
  'no ironing': '无熨烫',
  top: '所有顶面',
  topmost: '仅最高顶面',
  all_solid: '所有实心面',
  'all solid': '所有实心面',
  // 打印顺序与墙生成器
  'by layer': '按层打印',
  'by object': '按对象打印',
  classic: '经典',
  arachne: 'Arachne (变线宽)',
};

const SURFACE_PATTERN_OPTS = [
  { value: 'monotonicline', label: '单调线' },
  { value: 'monotonic', label: '单调线条' },
  { value: 'rectilinear', label: '直线' },
  { value: 'alignedrectilinear', label: '对齐直线' },
  { value: 'zig-zag', label: '之字形' },
  { value: 'concentric', label: '同心圆' },
  { value: 'hilbertcurve', label: '希尔伯特曲线' },
  { value: 'archimedeanchords', label: '阿基米德弦' },
  { value: 'octagramspiral', label: '八角螺旋' },
  { value: 'monotoniczigzags', label: '单调之字形' },
];

const SPARSE_INFILL_OPTS = [
  { value: 'gyroid', label: '螺旋体' },
  { value: 'grid', label: '网格' },
  { value: 'rectilinear', label: '直线' },
  { value: 'alignedrectilinear', label: '对齐直线' },
  { value: 'crosshatch', label: '交叉网格' },
  { value: 'cubic', label: '立方体' },
  { value: 'adaptivecubic', label: '自适应立方体' },
  { value: 'supportcubic', label: '支撑立方体' },
  { value: 'lightning', label: '闪电' },
  { value: 'triangles', label: '三角形' },
  { value: 'trihexagon', label: '三六边形' },
  { value: 'honeycomb', label: '蜂窝' },
  { value: '3dhoneycomb', label: '3D 蜂窝' },
  { value: 'concentric', label: '同心圆' },
  { value: 'zig-zag', label: '之字形' },
];

const ENUM_OPTIONS = {
  seam_position: [
    { value: 'aligned', label: '对齐' },
    { value: 'nearest', label: '最近' },
    { value: 'back', label: '背面' },
    { value: 'random', label: '随机' },
  ],
  seam_slope_type: [
    { value: 'none', label: '关闭' },
    { value: 'contour', label: '轮廓' },
    { value: 'contour_and_hole', label: '轮廓和孔洞' },
  ],
  wall_generator: [
    { value: 'classic', label: '经典' },
    { value: 'arachne', label: 'Arachne (变线宽)' },
  ],
  wall_sequence: [
    { value: 'inner wall/outer wall', label: '先内墙后外墙' },
    { value: 'outer wall/inner wall', label: '先外墙后内墙' },
    { value: 'inner/outer/inner wall', label: '内/外/内墙' },
  ],
  ironing_type: [
    { value: 'no ironing', label: '无熨烫' },
    { value: 'top', label: '所有顶面' },
    { value: 'topmost', label: '仅最高顶面' },
    { value: 'all solid', label: '所有实心面' },
  ],
  fuzzy_skin: [
    { value: 'none', label: '关闭' },
    { value: 'contour', label: '轮廓' },
    { value: 'contour_and_hole', label: '轮廓和孔洞' },
    { value: 'all_walls', label: '所有墙' },
  ],
  sparse_infill_pattern: SPARSE_INFILL_OPTS,
  top_surface_pattern: SURFACE_PATTERN_OPTS,
  bottom_surface_pattern: SURFACE_PATTERN_OPTS,
  internal_solid_infill_pattern: SURFACE_PATTERN_OPTS,
  support_type: [
    { value: 'normal(auto)', label: '普通(自动)' },
    { value: 'normal(manual)', label: '普通(手动)' },
    { value: 'tree(auto)', label: '树状(自动)' },
    { value: 'tree(manual)', label: '树状(手动)' },
  ],
  support_style: [
    { value: 'default', label: '默认' },
    { value: 'organic', label: '有机树状' },
    { value: 'tree_slim', label: '纤细树状' },
    { value: 'tree_strong', label: '强力树状' },
    { value: 'tree_hybrid', label: '混合树状' },
    { value: 'snug', label: '紧贴' },
    { value: 'grid', label: '网格' },
  ],
  support_interface_pattern: [
    { value: 'auto', label: '自动' },
    { value: 'rectilinear', label: '直线' },
    { value: 'concentric', label: '同心圆' },
    { value: 'rectilinear_interlaced', label: '直线交错' },
  ],
  support_base_pattern: [
    { value: 'default', label: '默认' },
    { value: 'rectilinear', label: '直线' },
    { value: 'rectilinear-grid', label: '直线网格' },
    { value: 'honeycomb', label: '蜂窝' },
    { value: 'lightning', label: '闪电' },
  ],
  brim_type: [
    { value: 'auto_brim', label: '自动裙边' },
    { value: 'no_brim', label: '无裙边' },
    { value: 'outer_only', label: '仅外裙边' },
    { value: 'inner_only', label: '仅内裙边' },
    { value: 'outer_and_inner', label: '内外裙边' },
  ],
  print_sequence: [
    { value: 'by layer', label: '按层打印' },
    { value: 'by object', label: '按对象打印' },
  ],
  timelapse_type: [
    { value: '0', label: '传统' },
    { value: '1', label: '平滑' },
  ],
};

/**
 * 常用工艺参数词典：key -> { label, group, unit?, bool?, base020? }
 * base020 为 0.4mm 喷嘴 0.20mm Standard 常见默认值，仅用于无 different_settings_to_system 时的差集兜底与默认对比参考。
 */
const PARAM_META = {
  // ---- 质量 ----
  layer_height: { label: '层高', group: 'quality', unit: 'mm', base020: '0.2' },
  initial_layer_print_height: { label: '首层层高', group: 'quality', unit: 'mm', base020: '0.2' },
  line_width: { label: '默认线宽', group: 'quality', unit: 'mm', base020: '0.42' },
  initial_layer_line_width: { label: '首层线宽', group: 'quality', unit: 'mm', base020: '0.5' },
  outer_wall_line_width: { label: '外墙线宽', group: 'quality', unit: 'mm', base020: '0.42' },
  inner_wall_line_width: { label: '内墙线宽', group: 'quality', unit: 'mm', base020: '0.45' },
  top_surface_line_width: { label: '顶面线宽', group: 'quality', unit: 'mm', base020: '0.42' },
  sparse_infill_line_width: { label: '稀疏填充线宽', group: 'quality', unit: 'mm', base020: '0.45' },
  internal_solid_infill_line_width: { label: '内部实心填充线宽', group: 'quality', unit: 'mm', base020: '0.42' },
  support_line_width: { label: '支撑线宽', group: 'quality', unit: 'mm', base020: '0.42' },
  seam_position: { label: '接缝位置', group: 'quality', base020: 'aligned' },
  seam_gap: { label: '接缝间隙', group: 'quality', base020: '10%' },
  seam_slope_type: { label: '斜拼接缝', group: 'quality', base020: 'none' },
  seam_slope_conditional: { label: '智能应用斜拼接缝', group: 'quality', bool: true, base020: '0' },
  scarf_angle_threshold: { label: '斜拼角度阈值', group: 'quality', unit: '°', base020: '155' },
  seam_slope_steps: { label: '斜拼段数', group: 'quality', base020: '10' },
  seam_slope_inner_walls: { label: '斜拼应用于内墙', group: 'quality', bool: true, base020: '0' },
  seam_slope_entire_loop: { label: '斜拼围绕整个围墙', group: 'quality', bool: true, base020: '0' },
  wall_generator: { label: '墙生成器', group: 'quality', base020: 'classic' },
  wall_sequence: { label: '墙体打印顺序', group: 'quality', base020: 'inner wall/outer wall' },
  only_one_wall_top: { label: '顶面单层墙', group: 'quality', bool: true, base020: '1' },
  only_one_wall_first_layer: { label: '首层单层墙', group: 'quality', bool: true, base020: '0' },
  precise_outer_wall: { label: '精确外墙', group: 'quality', bool: true, base020: '0' },
  elefant_foot_compensation: { label: '象脚补偿', group: 'quality', unit: 'mm', base020: '0.15' },
  xy_hole_compensation: { label: 'X-Y 孔洞尺寸补偿', group: 'quality', unit: 'mm', base020: '0' },
  xy_contour_compensation: { label: 'X-Y 外轮廓尺寸补偿', group: 'quality', unit: 'mm', base020: '0' },
  enable_arc_fitting: { label: '圆弧拟合', group: 'quality', bool: true, base020: '1' },
  ironing_type: { label: '熨烫类型', group: 'quality', base020: 'no_ironing' },
  ironing_speed: { label: '熨烫速度', group: 'quality', unit: 'mm/s', base020: '30' },
  ironing_flow: { label: '熨烫流量', group: 'quality', base020: '10%' },
  ironing_spacing: { label: '熨烫行距', group: 'quality', unit: 'mm', base020: '0.15' },
  bridge_flow: { label: '桥接流量比例', group: 'quality', base020: '1' },
  thick_bridges: { label: '厚桥接', group: 'quality', bool: true, base020: '0' },
  fuzzy_skin: { label: '绒毛表面', group: 'quality', base020: 'none' },
  min_bead_width: { label: '最小挤出线宽', group: 'quality', base020: '85%' },
  wall_transition_filter_deviation: { label: '墙过渡过滤偏差', group: 'quality', base020: '25%' },
  smooth_coefficient: { label: '平滑系数', group: 'quality', base020: '150' },
  // ---- 强度 ----
  wall_loops: { label: '墙层数', group: 'strength', base020: '2' },
  top_shell_layers: { label: '顶部壳体层数', group: 'strength', base020: '5' },
  top_shell_thickness: { label: '顶部壳体厚度', group: 'strength', unit: 'mm', base020: '0.8' },
  bottom_shell_layers: { label: '底部壳体层数', group: 'strength', base020: '3' },
  bottom_shell_thickness: { label: '底部壳体厚度', group: 'strength', unit: 'mm', base020: '0' },
  sparse_infill_density: { label: '稀疏填充密度', group: 'strength', base020: '15%' },
  sparse_infill_pattern: { label: '稀疏填充图案', group: 'strength', base020: 'grid' },
  top_surface_pattern: { label: '顶面图案', group: 'strength', base020: 'monotonicline' },
  bottom_surface_pattern: { label: '底面图案', group: 'strength', base020: 'monotonic' },
  internal_solid_infill_pattern: { label: '内部实心填充图案', group: 'strength', base020: 'monotonic' },
  infill_combination: { label: '组合填充', group: 'strength', bool: true, base020: '0' },
  infill_wall_overlap: { label: '填充/墙重叠度', group: 'strength', base020: '15%' },
  detect_thin_wall: { label: '检测薄壁', group: 'strength', bool: true, base020: '0' },
  skeleton_infill_density: { label: '骨架填充密度', group: 'strength', base020: '0%' },
  skin_infill_density: { label: '表皮填充密度', group: 'strength', base020: '0%' },
  // ---- 速度 ----
  initial_layer_speed: { label: '首层速度', group: 'speed', unit: 'mm/s', base020: '50' },
  initial_layer_infill_speed: { label: '首层填充速度', group: 'speed', unit: 'mm/s', base020: '105' },
  outer_wall_speed: { label: '外墙速度', group: 'speed', unit: 'mm/s', base020: '200' },
  inner_wall_speed: { label: '内墙速度', group: 'speed', unit: 'mm/s', base020: '300' },
  sparse_infill_speed: { label: '稀疏填充速度', group: 'speed', unit: 'mm/s', base020: '270' },
  internal_solid_infill_speed: { label: '内部实心填充速度', group: 'speed', unit: 'mm/s', base020: '250' },
  top_surface_speed: { label: '顶面速度', group: 'speed', unit: 'mm/s', base020: '200' },
  bridge_speed: { label: '桥接速度', group: 'speed', unit: 'mm/s', base020: '50' },
  gap_infill_speed: { label: '间隙填充速度', group: 'speed', unit: 'mm/s', base020: '250' },
  support_speed: { label: '支撑速度', group: 'speed', unit: 'mm/s', base020: '150' },
  support_interface_speed: { label: '支撑接触面速度', group: 'speed', unit: 'mm/s', base020: '80' },
  travel_speed: { label: '空驶速度', group: 'speed', unit: 'mm/s', base020: '500' },
  overhang_1_4_speed: { label: '悬垂速度 (10%-25%)', group: 'speed', unit: 'mm/s', base020: '0' },
  overhang_2_4_speed: { label: '悬垂速度 (25%-50%)', group: 'speed', unit: 'mm/s', base020: '50' },
  overhang_3_4_speed: { label: '悬垂速度 (50%-75%)', group: 'speed', unit: 'mm/s', base020: '30' },
  overhang_4_4_speed: { label: '悬垂速度 (75%-100%)', group: 'speed', unit: 'mm/s', base020: '10' },
  slow_down_for_overhangs: { label: '悬垂减速', group: 'speed', bool: true, base020: '1' },
  default_acceleration: { label: '常规打印加速度', group: 'speed', unit: 'mm/s²', base020: '10000' },
  outer_wall_acceleration: { label: '外墙加速度', group: 'speed', unit: 'mm/s²', base020: '5000' },
  initial_layer_acceleration: { label: '首层加速度', group: 'speed', unit: 'mm/s²', base020: '500' },
  z_direction_outwall_speed_continuous: { label: '外墙 Z 向连续减速', group: 'speed', bool: true, base020: '0' },
  // ---- 支撑 ----
  enable_support: { label: '开启支撑', group: 'support', bool: true, base020: '0' },
  support_type: { label: '支撑类型', group: 'support', base020: 'normal(auto)' },
  support_style: { label: '支撑风格', group: 'support', base020: 'default' },
  support_threshold_angle: { label: '支撑临界角度', group: 'support', unit: '°', base020: '30' },
  support_on_build_plate_only: { label: '仅在热床生成支撑', group: 'support', bool: true, base020: '0' },
  support_critical_regions_only: { label: '仅支撑关键区域', group: 'support', bool: true, base020: '0' },
  support_top_z_distance: { label: '顶部 Z 距离', group: 'support', unit: 'mm', base020: '0.2' },
  support_bottom_z_distance: { label: '底部 Z 距离', group: 'support', unit: 'mm', base020: '0.2' },
  support_object_xy_distance: { label: '支撑/模型 XY 间距', group: 'support', unit: 'mm', base020: '0.35' },
  support_interface_top_layers: { label: '顶部接触面层数', group: 'support', base020: '2' },
  support_interface_bottom_layers: { label: '底部接触面层数', group: 'support', base020: '2' },
  support_interface_pattern: { label: '接触面图案', group: 'support', base020: 'auto' },
  support_interface_spacing: { label: '顶部接触面间距', group: 'support', unit: 'mm', base020: '0.5' },
  support_base_pattern: { label: '支撑主干图案', group: 'support', base020: 'default' },
  support_base_pattern_spacing: { label: '支撑图案间距', group: 'support', unit: 'mm', base020: '2.5' },
  tree_support_branch_angle: { label: '树状分支角度', group: 'support', unit: '°', base020: '45' },
  tree_support_branch_diameter: { label: '树状分支直径', group: 'support', unit: 'mm', base020: '2' },
  tree_support_wall_count: { label: '树状支撑墙层数', group: 'support', base020: '0' },
  raft_layers: { label: '底座层数 (Raft)', group: 'support', base020: '0' },
  raft_first_layer_expansion: { label: '底座首层外扩', group: 'support', unit: 'mm', base020: '2' },
  // ---- 其他 ----
  brim_type: { label: '裙边类型 (Brim)', group: 'other', base020: 'auto_brim' },
  brim_width: { label: '裙边宽度', group: 'other', unit: 'mm', base020: '5' },
  brim_object_gap: { label: '裙边与对象间隙', group: 'other', unit: 'mm', base020: '0.1' },
  skirt_loops: { label: '外围裙线圈数', group: 'other', base020: '0' },
  spiral_mode: { label: '花瓶模式 (螺旋外轮廓)', group: 'other', bool: true, base020: '0' },
  enable_prime_tower: { label: '启用擦料塔', group: 'other', bool: true, base020: '1' },
  prime_tower_width: { label: '擦料塔宽度', group: 'other', unit: 'mm', base020: '35' },
  print_sequence: { label: '打印顺序', group: 'other', base020: 'by layer' },
  timelapse_type: { label: '延时摄影模式', group: 'other', base020: '0' },
};

/** 纯噪音/身份键，不应算作工艺改动项 */
const IGNORE_DIFF_KEYS = new Set([
  'print_settings_id', 'printer_settings_id', 'filament_settings_id', 'printer_model',
  'inherits', 'from', 'version', 'type', 'name', 'setting_id', 'different_settings_to_system',
  'compatible_printers', 'compatible_printers_condition', 'curr_bed_type',
  'filament_colour', 'filament_ids', 'filament_map', 'flush_volumes_matrix',
  'flush_volumes_vector', 'printable_area', 'bed_exclude_area',
]);

function inferGroup(key) {
  const k = String(key || '').toLowerCase();
  if (PARAM_META[k]) return PARAM_META[k].group;
  if (/support|tree_support|raft/.test(k)) return 'support';
  if (/speed|accel|jerk|overhang/.test(k)) return 'speed';
  if (/infill|wall_loops|shell|skin|skeleton|solid/.test(k)) return 'strength';
  if (/layer|line_width|seam|scarf|ironing|bridge|fuzzy|bead|wall|smooth|arc|elefant|xy_/.test(k)) return 'quality';
  return 'other';
}

function formatParamValue(key, rawValue) {
  const meta = PARAM_META[key];
  const raw = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  const s = raw == null ? '' : String(raw).trim();
  if (!s) return '—';
  if (meta && meta.bool) {
    if (s === '1' || s.toLowerCase() === 'true') return '开启';
    if (s === '0' || s.toLowerCase() === 'false') return '关闭';
  }
  if (key === 'timelapse_type') {
    if (s === '0') return '传统';
    if (s === '1') return '平滑';
  }
  const low = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(VALUE_LABELS, low)) {
    return VALUE_LABELS[low];
  }
  if (meta && meta.unit && !s.endsWith(meta.unit) && !s.endsWith('%')) {
    return s + ' ' + meta.unit;
  }
  return s;
}

function makeParamEntry(key, rawValue, { isBase020 = true } = {}) {
  const meta = PARAM_META[key] || null;
  const group = inferGroup(key);
  const val = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  const valueStr = val == null ? '' : String(val);
  return {
    key,
    label: meta ? meta.label : key,
    group,
    groupLabel: GROUP_LABELS[group] || '其他',
    value: valueStr,
    displayValue: formatParamValue(key, valueStr),
    defaultValue: (isBase020 && meta && meta.base020 != null) ? formatParamValue(key, meta.base020) : '',
    unit: (meta && meta.unit) || '',
  };
}

function normNumStr(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (/%$/.test(s)) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? (n + '%') : s;
  }
  const n = Number(s);
  return (s !== '' && Number.isFinite(n)) ? String(n) : s;
}

function pickAt(val, idx) {
  if (Array.isArray(val)) return val[idx] != null ? val[idx] : val[0];
  return val;
}

function readZipEntrySafe(entries, nameLower, maxBytes) {
  const e = entries.find((x) => x && !x.isDirectory && String(x.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === nameLower);
  if (!e) return null;
  const sz = Number(e.header && e.header.size) || 0;
  if (sz > maxBytes) return null;
  const data = e.getData();
  if (!Buffer.isBuffer(data) || data.length > maxBytes) return null;
  return data;
}

function extractCoverFromEntries(entries) {
  // 1) 优先匹配与主库缩略图一致的封面图：Auxiliaries/Model Pictures 实拍图 → thumbnails/thumbnail.* → metadata/plate_1.*
  const picEntry = (entries || []).find((e) => {
    if (!e || e.isDirectory) return false;
    const n = String(e.entryName || '').replace(/\\/g, '/').toLowerCase();
    return n.startsWith('auxiliaries/model pictures/') && /\.(png|jpe?g|webp)$/i.test(n);
  });
  if (picEntry) {
    const sz = Number(picEntry.header && picEntry.header.size) || 0;
    if (sz > 0 && sz <= MAX_THUMB_BYTES) {
      const data = picEntry.getData();
      if (Buffer.isBuffer(data) && data.length > 0 && data.length <= MAX_THUMB_BYTES) {
        return { data, entry: picEntry.entryName };
      }
    }
  }
  const candidates = [
    'thumbnails/thumbnail.png',
    'thumbnails/thumbnail.jpg',
    'thumbnails/thumbnail.jpeg',
    'metadata/thumbnail.png',
    'metadata/plate_1.png',
    'metadata/plate_1.jpg',
    'metadata/plate_1_small.png',
    'metadata/top_1.png',
  ];
  for (const c of candidates) {
    const buf = readZipEntrySafe(entries, c, MAX_THUMB_BYTES);
    if (buf && buf.length > 0) return { data: buf, entry: c };
  }
  return null;
}

function inferBasePreset(cfg) {
  const lh = Number(cfg.layer_height);
  if (Number.isFinite(lh) && lh > 0) {
    const tag = lh.toFixed(2) + 'mm Standard';
    return tag;
  }
  return '0.20mm Standard';
}

/**
 * 从 3MF 提取：
 *   1. processPreset：仅包含玩家修改过的差异参数（优先 different_settings_to_system[0]，兜底相对 0.20mm Standard 基线 diff）
 *   2. filaments：所有耗材槽位（含温床/流量/最大体积速度/耗材种类与该槽位修改项）
 *   3. cover：默认封面图 Buffer（若存在）
 */
function extractFrom3mf(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('找不到指定的 3MF 文件');
  }
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size === 0) throw new Error('指定的 3MF 文件为空');
  if (st.size > MAX_3MF_FILE_BYTES) throw new Error('3MF 文件超过 400 MB 安全上限，暂不支持解析');
  let zip;
  try { zip = new AdmZip(filePath); }
  catch (_) { zip = new AdmZip(fs.readFileSync(filePath)); }
  const entries = zip.getEntries();
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error('无法读取 3MF 压缩包内容');
  }

  const cfgBuf = readZipEntrySafe(entries, 'metadata/project_settings.config', MAX_CONFIG_BYTES);
  if (!cfgBuf) {
    throw new Error('该 3MF 不包含 Metadata/project_settings.config（请使用 Bambu / Orca / 快造 / 创想保存的项目 3MF）');
  }
  let cfg;
  try {
    const txt = cfgBuf.toString('utf8');
    cfg = JSON.parse(txt.charCodeAt(0) === 0xfeff ? txt.slice(1) : txt);
  } catch (e) {
    throw new Error('project_settings.config JSON 解析失败：' + (e && e.message ? e.message : String(e)));
  }
  if (!cfg || typeof cfg !== 'object') throw new Error('project_settings.config 内容无效');

  // 1. 提取玩家修改过的工艺差异参数（只展示修改项，不展示未改默认项）
  const diffArr = Array.isArray(cfg.different_settings_to_system) ? cfg.different_settings_to_system : [];
  const rawProcessKeys = typeof diffArr[0] === 'string'
    ? diffArr[0].split(';').map((s) => s.trim()).filter(Boolean)
    : [];

  let diffSource = 'system_diff';
  let keysToExtract = rawProcessKeys.filter((k) => !IGNORE_DIFF_KEYS.has(k) && Object.prototype.hasOwnProperty.call(cfg, k));

  if (!keysToExtract.length) {
    // 兜底：无 different_settings_to_system 时，与内置 0.20mm Standard 基线逐项 diff
    diffSource = 'baseline_020';
    for (const [k, meta] of Object.entries(PARAM_META)) {
      if (meta.base020 == null) continue;
      if (!Object.prototype.hasOwnProperty.call(cfg, k)) continue;
      const cur = pickAt(cfg[k], 0);
      if (normNumStr(cur) !== normNumStr(meta.base020)) {
        keysToExtract.push(k);
      }
    }
  } else {
    // 若层高被改离 0.20mm 且没出现在 diff 列表里（例如从 0.12mm 系统预设改的），自动补充层高方便一眼看清
    if (cfg.layer_height != null && normNumStr(cfg.layer_height) !== '0.2' && !keysToExtract.includes('layer_height')) {
      keysToExtract.unshift('layer_height');
    }
  }

  const basePreset = inferBasePreset(cfg);
  const isBase020 = /^0\.20?mm/i.test(basePreset);
  const groupOrder = { quality: 0, strength: 1, speed: 2, support: 3, other: 4 };
  const diffParams = [];
  const rawDiffMap = {};
  const seen = new Set();
  for (const k of keysToExtract) {
    if (seen.has(k)) continue;
    seen.add(k);
    const val = cfg[k];
    if (val === undefined || val === null) continue;
    rawDiffMap[k] = Array.isArray(val) ? val[0] : val;
    diffParams.push(makeParamEntry(k, val, { isBase020 }));
  }
  diffParams.sort((a, b) => (groupOrder[a.group] - groupOrder[b.group]) || a.label.localeCompare(b.label, 'zh-CN'));

  // 推荐正面固定的前 4 个核心亮点参数
  const PIN_PRIORITY = [
    'layer_height', 'sparse_infill_pattern', 'sparse_infill_density', 'wall_loops',
    'outer_wall_speed', 'enable_support', 'support_type', 'support_threshold_angle',
    'seam_position', 'seam_slope_type', 'top_shell_layers', 'bottom_shell_layers',
  ];
  const pinnedKeys = [];
  for (const pk of PIN_PRIORITY) {
    if (diffParams.some((p) => p.key === pk)) pinnedKeys.push(pk);
    if (pinnedKeys.length >= 4) break;
  }
  for (const p of diffParams) {
    if (pinnedKeys.length >= 4) break;
    if (!pinnedKeys.includes(p.key)) pinnedKeys.push(p.key);
  }

  // 2. 提取耗材槽位信息（用于一键创建耗材卡）
  const filIds = Array.isArray(cfg.filament_settings_id) ? cfg.filament_settings_id : (cfg.filament_settings_id ? [cfg.filament_settings_id] : []);
  const slotCount = Math.max(1, filIds.length);
  const filaments = [];
  const seenFil = new Set();
  for (let i = 0; i < slotCount; i++) {
    const name = String(pickAt(cfg.filament_settings_id, i) || '').trim();
    const type = String(pickAt(cfg.filament_type, i) || 'PLA').trim();
    const vendor = String(pickAt(cfg.filament_vendor, i) || '').trim();
    const nozzle = pickAt(cfg.nozzle_temperature, i);
    const color = pickAt(cfg.filament_colour, i);
    const normCol = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color.trim()) ? color.trim().toUpperCase() : '#64748B';
    // 同名但不同颜色或不同喷嘴温度的槽位都保留，避免 4 色模型漏槽
    const sig = [name, type, normCol, nozzle != null ? String(nozzle) : ''].join('|').toLowerCase();
    if (seenFil.has(sig) && i > 0) continue;
    seenFil.add(sig);

    const nozzleInit = pickAt(cfg.nozzle_temperature_initial_layer, i);
    const bed = pickAt(cfg.textured_plate_temp, i) || pickAt(cfg.hot_plate_temp, i) || pickAt(cfg.cool_plate_temp, i);
    const flow = pickAt(cfg.filament_flow_ratio, i);
    const mvs = pickAt(cfg.filament_max_volumetric_speed, i);
    const retLen = pickAt(cfg.filament_retraction_length, i);
    const retSpd = pickAt(cfg.filament_retraction_speed, i);
    const retParts = [];
    if (retLen != null && String(retLen).trim() !== '' && String(retLen).toLowerCase() !== 'nil') {
      retParts.push(String(retLen).trim() + ' mm');
    }
    if (retSpd != null && String(retSpd).trim() !== '' && String(retSpd).toLowerCase() !== 'nil') {
      retParts.push(String(retSpd).trim() + ' mm/s');
    }
    const cost = pickAt(cfg.filament_cost, i);
    const slotDiffStr = typeof diffArr[i + 1] === 'string' ? diffArr[i + 1] : '';
    const slotDiffKeys = slotDiffStr ? slotDiffStr.split(';').map((s) => s.trim()).filter(Boolean) : [];
    const slotFilId = String(pickAt(cfg.filament_ids, i) || '').trim();
    const inheritsGroup = Array.isArray(cfg.inherits_group) ? cfg.inherits_group : [];
    const slotInherits = typeof inheritsGroup[i + 1] === 'string' ? inheritsGroup[i + 1].trim() : '';

    // 完整捕获该槽位全部底层耗材参数（密度/粘接性/冲击强度/冷却风扇/软化温度/起止 G-code 等），
    // 确保跨 3MF 导入或云端分享后仍能 1:1 完整还原，绝不残留目标文件原本的 PLA 底层参数
    const rawFilamentProfile = {};
    for (const fk of FILAMENT_SLOT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(cfg, fk)) continue;
      const v = pickAt(cfg[fk], i);
      if (v === undefined || v === null) continue;
      const s = String(v);
      if (s !== '' || fk === 'filament_start_gcode' || fk === 'filament_end_gcode') {
        rawFilamentProfile[fk] = s;
      }
    }

    filaments.push({
      slot: i + 1,
      name: name || ((vendor ? vendor + ' ' : '') + type),
      brand: vendor || '其他 / 自定义',
      filamentType: type || 'PLA',
      color: normCol,
      nozzleTemp: nozzle != null ? String(nozzle) : '',
      nozzleInitTemp: nozzleInit != null ? String(nozzleInit) : '',
      bedTemp: bed != null ? String(bed) : '',
      flowRatio: flow != null ? String(flow) : '',
      maxVolumetricSpeed: mvs != null ? String(mvs) : '',
      retraction: retParts.join(' / '),
      pricePerKg: Number.isFinite(Number(cost)) && Number(cost) > 0 ? Number(cost) : 0,
      printerModel: String(cfg.printer_model || cfg.printer_settings_id || '').trim(),
      modifiedKeys: slotDiffKeys,
      slicerPresetName: name,
      slicerPresetInherits: slotInherits,
      slicerFilamentId: slotFilId,
      rawFilamentProfile: sanitizeFilamentProfile(rawFilamentProfile),
    });
  }

  const cover = extractCoverFromEntries(entries);
  const presetName = String(cfg.print_settings_id || '').trim() || '自定义打印参数';
  const nozzleDia = String(pickAt(cfg.nozzle_diameter, 0) || '0.4').trim();

  return {
    ok: true,
    diffSource,
    processPreset: {
      name: presetName,
      basePreset,
      printerModel: String(cfg.printer_model || cfg.printer_settings_id || '').trim(),
      nozzleDiameter: nozzleDia,
      layerHeight: cfg.layer_height != null ? String(cfg.layer_height) : '0.2',
      filamentType: (filaments[0] && filaments[0].filamentType) || 'PLA',
      diffParams,
      rawDiffMap,
      pinnedKeys,
      totalConfigKeys: Object.keys(cfg).length,
    },
    filaments,
    cover,
  };
}

/** 导出 Bambu Studio / OrcaSlicer 可直接导入的用户工艺预设 JSON */
function exportSlicerPresetJson(card) {
  const name = String((card && card.name) || 'PrintShelf_Preset').trim();
  const base = String((card && card.basePreset) || '0.20mm Standard').trim();
  const nozzle = String((card && card.nozzleDiameter) || '0.4').trim();
  const inherits = base.includes('@') ? base : (base + ' @BBL X1C');

  const out = {
    type: 'process',
    name,
    from: 'User',
    instantiation: 'true',
    inherits,
    version: '1.9.0.0',
    compatible_printers: [],
    _printshelf_meta: {
      exportedBy: 'PrintShelf Workshop',
      nozzleDiameter: nozzle,
      printerModel: String((card && card.printerModel) || ''),
      filamentType: String((card && card.filamentType) || ''),
    },
  };

  // 先写入原始差异键值对，再以用户编辑后的 diffParams 覆盖
  if (card && card.rawDiffMap && typeof card.rawDiffMap === 'object') {
    for (const [k, v] of Object.entries(card.rawDiffMap)) {
      if (!IGNORE_DIFF_KEYS.has(k) && v !== undefined && v !== null) {
        out[k] = String(v);
      }
    }
  }
  if (card && Array.isArray(card.diffParams)) {
    for (const p of card.diffParams) {
      if (!p || !p.key || IGNORE_DIFF_KEYS.has(p.key)) continue;
      if (p.value !== undefined && p.value !== null && String(p.value).trim() !== '') {
        out[p.key] = String(p.value).trim();
      }
    }
  }
  return JSON.stringify(out, null, 2);
}

/**
 * 将参数卡的修改项写入目标 .3mf 的 Metadata/project_settings.config（写出到 out3mfPath，不破坏原文件）。
 * 保留目标 3MF 的 3D 网格、分盘、机型与耗材槽位，仅覆写工艺差异键并合并 different_settings_to_system[0]。
 */
function applyPresetTo3mf(card, src3mfPath, out3mfPath) {
  if (!card || card.kind !== 'preset') throw new Error('仅参数卡支持导入到 3MF');
  if (!src3mfPath || !fs.existsSync(src3mfPath)) throw new Error('找不到目标 3MF 文件');
  if (!out3mfPath) throw new Error('未指定输出 3MF 路径');

  const updates = Object.create(null);
  const canApplyKey = (k) => typeof k === 'string' && SAFE_CONFIG_KEY_RE.test(k) && !FORBIDDEN_KEYS.has(k) && !IGNORE_DIFF_KEYS.has(k);
  if (card.rawDiffMap && typeof card.rawDiffMap === 'object') {
    for (const [k, v] of Object.entries(card.rawDiffMap)) {
      if (canApplyKey(k) && v !== undefined && v !== null && String(v).trim() !== '') {
        updates[k] = String(v).trim();
      }
    }
  }
  if (Array.isArray(card.diffParams)) {
    for (const p of card.diffParams) {
      if (!p || !canApplyKey(p.key)) continue;
      if (p.value !== undefined && p.value !== null && String(p.value).trim() !== '') {
        updates[p.key] = String(p.value).trim();
      }
    }
  }
  const appliedKeys = Object.keys(updates);
  if (!appliedKeys.length) throw new Error('该参数卡还没有可写入的修改参数');

  let zip;
  try { zip = new AdmZip(src3mfPath); }
  catch (_) { zip = new AdmZip(fs.readFileSync(src3mfPath)); }
  const entries = zip.getEntries();
  if (!Array.isArray(entries) || !entries.length) throw new Error('目标 3MF 压缩包无效');

  const cfgEntry = entries.find((x) => x && !x.isDirectory
    && String(x.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'metadata/project_settings.config');

  let cfg = null;
  let hadProjectConfig = false;
  let entryName = 'Metadata/project_settings.config';
  if (cfgEntry) {
    entryName = cfgEntry.entryName;
    const declSize = Number(cfgEntry.header && cfgEntry.header.size) || 0;
    if (declSize > MAX_CONFIG_BYTES) throw new Error('目标 3MF 配置文件体积异常，已拒绝写入');
    const rawBuf = cfgEntry.getData();
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length > MAX_CONFIG_BYTES) {
      throw new Error('目标 3MF 配置文件解压体积超限，已拒绝写入');
    }
    const txt = rawBuf.toString('utf8');
    try {
      cfg = JSON.parse(txt.charCodeAt(0) === 0xfeff ? txt.slice(1) : txt);
      hadProjectConfig = !!(cfg && typeof cfg === 'object' && !Array.isArray(cfg));
    } catch (_) {
      cfg = null;
    }
  }
  if (!hadProjectConfig) {
    cfg = {
      from: 'User',
      version: '1.9.0.0',
      different_settings_to_system: ['', ''],
    };
  }

  for (const [k, v] of Object.entries(updates)) {
    // 若原 3MF 中该键为数组形态，保持数组结构仅覆写首项，避免切片器解析类型不匹配
    if (Array.isArray(cfg[k])) {
      cfg[k] = cfg[k].length ? [v, ...cfg[k].slice(1)] : [v];
    } else {
      cfg[k] = v;
    }
  }
  const presetName = String(card.name || 'PrintShelf_Preset').trim();
  if (presetName) cfg.print_settings_id = presetName;

  // 合并 different_settings_to_system[0]，让切片软件打开后高亮这些已套用参数
  const diffArr = Array.isArray(cfg.different_settings_to_system)
    ? cfg.different_settings_to_system.slice()
    : [''];
  const existingKeys = typeof diffArr[0] === 'string'
    ? diffArr[0].split(';').map((s) => s.trim()).filter(Boolean)
    : [];
  const mergedKeys = Array.from(new Set([...existingKeys, ...appliedKeys]));
  diffArr[0] = mergedKeys.join(';');
  cfg.different_settings_to_system = diffArr;

  const cfgBuf = Buffer.from(JSON.stringify(cfg, null, 4), 'utf8');
  if (cfgEntry) {
    zip.updateFile(entryName, cfgBuf);
  } else {
    zip.addFile(entryName, cfgBuf);
  }

  const outDir = path.dirname(out3mfPath);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpOut = out3mfPath + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 7);
  try {
    zip.writeZip(tmpOut);
    try {
      fs.renameSync(tmpOut, out3mfPath);
    } catch (e) {
      if (e && (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES')) {
        try { fs.unlinkSync(out3mfPath); } catch (_) { /* ignore */ }
        fs.renameSync(tmpOut, out3mfPath);
      } else {
        throw e;
      }
    }
  } catch (e) {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) { /* ignore */ }
    throw e;
  }

  return {
    outPath: out3mfPath,
    fileName: path.basename(out3mfPath),
    appliedCount: appliedKeys.length,
    appliedKeys,
    hadProjectConfig,
  };
}

function parseTempSpec(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const clampTemp = (n) => Math.max(0, Math.min(450, Math.round(n)));
  const range = /(\d+(?:\.\d+)?)\s*[-~～至到]\s*(\d+(?:\.\d+)?)/.exec(s);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0) {
      const lo = clampTemp(Math.min(a, b));
      const hi = clampTemp(Math.max(a, b));
      return { value: String(Math.round((lo + hi) / 2)), low: String(lo), high: String(hi) };
    }
  }
  const single = /(-?\d+(?:\.\d+)?)/.exec(s);
  if (single) {
    const v = Number(single[1]);
    if (Number.isFinite(v) && v >= 0 && v <= 450) {
      return { value: String(Math.round(v)), low: null, high: null };
    }
  }
  return null;
}

function parseNumStr(raw, { min = 0, max = 100000 } = {}) {
  const m = /(-?\d+(?:\.\d+)?)/.exec(String(raw == null ? '' : raw).trim());
  if (!m) return '';
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < min || n > max) return '';
  return String(n);
}

function parseRetractionSpec(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { length: '', speed: '' };
  const parts = s.split(/[\/|,，;；]+/).map((p) => p.trim()).filter(Boolean);
  let length = '';
  let speed = '';
  for (const p of parts) {
    if (/mm\/s|速度|speed/i.test(p)) {
      const n = parseNumStr(p, { min: 0, max: 500 });
      if (n) speed = n;
    } else if (!length) {
      const n = parseNumStr(p, { min: 0, max: 30 });
      if (n) length = n;
    } else if (!speed) {
      const n = parseNumStr(p, { min: 0, max: 500 });
      if (n) speed = n;
    }
  }
  return { length, speed };
}

/**
 * 写入多槽位耗材数组：
 * - 已有数组时，未触及槽位保持原值（长度不足时用最后一个已有值补齐）；
 * - 原 3MF 缺失该键时，未触及槽位填充中性默认 untouchedFallback（可为函数 (slotIdx) => str），
 *   绝不把 1 号槽的新耗材参数污染到 2~N 号槽。
 */
function setSlotArray(cfg, key, targetSlots, totalSlots, val, untouchedFallback = '') {
  const hadArr = Array.isArray(cfg[key]) && cfg[key].length > 0;
  const cur = Array.isArray(cfg[key])
    ? cfg[key].map((x) => (x == null ? '' : String(x)))
    : (cfg[key] != null ? [String(cfg[key])] : []);
  const padFor = (idx) => {
    if (hadArr) return cur[cur.length - 1];
    if (typeof untouchedFallback === 'function') return String(untouchedFallback(idx));
    return String(untouchedFallback);
  };
  while (cur.length < totalSlots) cur.push(padFor(cur.length));
  for (const idx of targetSlots) {
    if (idx >= 0 && idx < cur.length) cur[idx] = String(val);
  }
  cfg[key] = cur;
}

/**
 * 将耗材卡的耗材丝预设完整整槽替换写入目标 .3mf 的 Metadata/project_settings.config（不覆盖原文件）。
 *
 * 三层完整整槽替换策略（彻底清除原 3MF 的 PLA 等旧材质底层参数残留）：
 *   1. 若本机切片软件（Bambu Studio / OrcaSlicer / Creality Print）存在同名预设，展开其完整 inherits/include
 *      继承链做 1:1 整槽替换（未改参数时清空 diff，切片软件直接识别为干净无 `*` 号的原预设）；
 *   2. 否则匹配本机对应材质与机型的系统基准预设，再叠加卡片携带的 rawFilamentProfile 完整快照；
 *   3. 最终兜底使用内置各材质（PLA/PETG/ABS/ASA/TPU/PC/PA）完整物理与冷却基准表。
 */
function applyFilamentTo3mf(card, src3mfPath, out3mfPath, { slotScope = 'first', slicerRoots } = {}) {
  if (!card || card.kind !== 'filament') throw new Error('仅耗材卡支持替换 3MF 耗材预设');
  if (!src3mfPath || !fs.existsSync(src3mfPath)) throw new Error('找不到目标 3MF 文件');
  if (!out3mfPath) throw new Error('未指定输出 3MF 路径');

  let zip;
  try { zip = new AdmZip(src3mfPath); }
  catch (_) { zip = new AdmZip(fs.readFileSync(src3mfPath)); }
  const entries = zip.getEntries();
  if (!Array.isArray(entries) || !entries.length) throw new Error('目标 3MF 压缩包无效');

  const cfgEntry = entries.find((x) => x && !x.isDirectory
    && String(x.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'metadata/project_settings.config');

  let cfg = null;
  let hadProjectConfig = false;
  let entryName = 'Metadata/project_settings.config';
  if (cfgEntry) {
    entryName = cfgEntry.entryName;
    const declSize = Number(cfgEntry.header && cfgEntry.header.size) || 0;
    if (declSize > MAX_CONFIG_BYTES) throw new Error('目标 3MF 配置文件体积异常，已拒绝写入');
    const rawBuf = cfgEntry.getData();
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length > MAX_CONFIG_BYTES) {
      throw new Error('目标 3MF 配置文件解压体积超限，已拒绝写入');
    }
    const txt = rawBuf.toString('utf8');
    try {
      cfg = JSON.parse(txt.charCodeAt(0) === 0xfeff ? txt.slice(1) : txt);
      hadProjectConfig = !!(cfg && typeof cfg === 'object' && !Array.isArray(cfg));
    } catch (_) {
      cfg = null;
    }
  }
  if (!hadProjectConfig) {
    cfg = {
      from: 'User',
      version: '1.9.0.0',
      different_settings_to_system: ['', ''],
    };
  }

  const slotCounts = [1];
  for (const k of ['filament_settings_id', 'filament_type', 'filament_colour']) {
    if (Array.isArray(cfg[k]) && cfg[k].length) slotCounts.push(cfg[k].length);
  }
  const totalSlots = Math.max(...slotCounts);
  const targetSlots = slotScope === 'all'
    ? Array.from({ length: totalSlots }, (_, i) => i)
    : [0];

  // 记录未替换槽位的原始材质基准，确保新增缺失键时绝不把目标槽的新耗材参数污染到 2~N 号槽
  const origSlotBaselines = [];
  for (let i = 0; i < totalSlots; i++) {
    const origT = String(pickAt(cfg.filament_type, i) || 'PLA');
    const origN = String(pickAt(cfg.filament_settings_id, i) || '');
    origSlotBaselines.push(getBuiltinMaterialBaseline(origT, origN).profile);
  }
  const origNozzleAt = (idx) => String(pickAt(cfg.nozzle_temperature, idx) || '220');
  const origBedAt = (idx) => String(
    pickAt(cfg.textured_plate_temp, idx) || pickAt(cfg.hot_plate_temp, idx) || pickAt(cfg.cool_plate_temp, idx) || '55'
  );

  // 第 1 步：解析完整底层耗材参数集（本机同名预设 > 本机材质系统预设 > 内置材质完整基准）
  const targetPrinterModel = String(cfg.printer_model || cfg.printer_settings_id || '').trim();
  const targetNozzle = String(pickAt(cfg.nozzle_diameter, 0) || '0.4').trim();
  const resolvedBase = resolveFilamentBaseForCard(card, {
    targetPrinterModel,
    targetNozzle,
    roots: slicerRoots,
  });

  // 组装最终完整槽位参数对象
  const finalProfile = { ...resolvedBase.profile };
  const cardSnapshot = sanitizeFilamentProfile(card.rawFilamentProfile);
  const hasSnapshot = Object.keys(cardSnapshot).length > 0;
  const isRebased = !!resolvedBase.rebasedCrossPrinter;
  const explicitOverrides = [];

  if (isRebased && resolvedBase.userOwnOverrides) {
    // 跨机型换底座模式：以目标机型原生系统底座为底盘，仅叠加用户原预设 JSON 里亲自改动过的项（如温度）
    for (const [k, v] of Object.entries(resolvedBase.userOwnOverrides)) {
      if (!FILAMENT_SLOT_KEYS.has(k)) continue;
      finalProfile[k] = v;
      explicitOverrides.push(k);
    }
  } else if (!resolvedBase.exactPresetMatch && hasSnapshot) {
    // 未命中本机同名预设、但卡片自带提取快照（如云端下载的耗材卡），完整叠加快照覆盖默认基准
    Object.assign(finalProfile, cardSnapshot);
  }

  // 第 2 步：叠加耗材卡表单字段（跨机型换底座时，若表单值与源预设原继承默认值一致说明用户未在卡片里额外改动，
  // 不把源机型 A2L 的默认流量 0.94 / 体积速 13 强行覆写到目标机型 P2S 的 0.95 / 15）
  const formRefProfile = (isRebased && resolvedBase.sourceResolvedProfile)
    ? resolvedBase.sourceResolvedProfile
    : (resolvedBase.exactPresetMatch ? finalProfile : null);
  const sameAsFormRef = (key, val) => !!(formRefProfile && formRefProfile[key] != null && normNumStr(formRefProfile[key]) === normNumStr(val));

  const filType = String(card.filamentType || '').trim();
  if (filType) {
    if (!sameAsFormRef('filament_type', filType) && normNumStr(finalProfile.filament_type) !== normNumStr(filType)) {
      finalProfile.filament_type = filType;
      explicitOverrides.push('filament_type');
    }
  }
  const brand = String(card.brand || '').trim();
  if (brand && brand !== '其他 / 自定义') {
    const refBrand = formRefProfile ? String(formRefProfile.filament_vendor || '').trim() : '';
    if ((!formRefProfile || refBrand !== brand) && String(finalProfile.filament_vendor || '').trim() !== brand) {
      finalProfile.filament_vendor = brand;
      explicitOverrides.push('filament_vendor');
    }
  }

  const nozzle = parseTempSpec(card.nozzleTemp);
  if (nozzle) {
    if (!sameAsFormRef('nozzle_temperature', nozzle.value)) {
      finalProfile.nozzle_temperature = nozzle.value;
      finalProfile.nozzle_temperature_initial_layer = nozzle.value;
      explicitOverrides.push('nozzle_temperature', 'nozzle_temperature_initial_layer');
    }
    if (nozzle.low && nozzle.high) {
      if (!sameAsFormRef('nozzle_temperature_range_low', nozzle.low)) {
        finalProfile.nozzle_temperature_range_low = nozzle.low;
        explicitOverrides.push('nozzle_temperature_range_low');
      }
      if (!sameAsFormRef('nozzle_temperature_range_high', nozzle.high)) {
        finalProfile.nozzle_temperature_range_high = nozzle.high;
        explicitOverrides.push('nozzle_temperature_range_high');
      }
    }
  }

  const bed = parseTempSpec(card.bedTemp);
  const matFamily = normalizeMaterialFamily(finalProfile.filament_type || filType, card.name);
  if (bed) {
    const refPrimaryBed = formRefProfile ? (formRefProfile.textured_plate_temp || formRefProfile.hot_plate_temp || '') : '';
    const bedChangedFromRef = !formRefProfile || normNumStr(refPrimaryBed) !== normNumStr(bed.value);
    if (bedChangedFromRef) {
      const activeBedKeys = [
        'textured_plate_temp', 'textured_plate_temp_initial_layer',
        'hot_plate_temp', 'hot_plate_temp_initial_layer',
        'eng_plate_temp', 'eng_plate_temp_initial_layer',
        'effect_plate_temp', 'effect_plate_temp_initial_layer',
        'supertack_plate_temp', 'supertack_plate_temp_initial_layer',
      ];
      if (matFamily === 'PLA' || matFamily === 'TPU') {
        activeBedKeys.push('cool_plate_temp', 'cool_plate_temp_initial_layer');
      }
      for (const bk of activeBedKeys) {
        if (Object.prototype.hasOwnProperty.call(cfg, bk) || Object.prototype.hasOwnProperty.call(finalProfile, bk)
          || bk.startsWith('textured_plate_') || bk.startsWith('hot_plate_')) {
          finalProfile[bk] = bed.value;
          explicitOverrides.push(bk);
        }
      }
    }
  }

  const flow = parseNumStr(card.flowRatio, { min: 0.1, max: 3 });
  if (flow && !sameAsFormRef('filament_flow_ratio', flow)) {
    finalProfile.filament_flow_ratio = flow;
    explicitOverrides.push('filament_flow_ratio');
  }

  const mvs = parseNumStr(card.maxVolumetricSpeed, { min: 0.5, max: 200 });
  if (mvs && !sameAsFormRef('filament_max_volumetric_speed', mvs)) {
    finalProfile.filament_max_volumetric_speed = mvs;
    explicitOverrides.push('filament_max_volumetric_speed');
  }

  const ret = parseRetractionSpec(card.retraction);
  if (ret.length && !sameAsFormRef('filament_retraction_length', ret.length)) {
    finalProfile.filament_retraction_length = ret.length;
    explicitOverrides.push('filament_retraction_length');
  }
  if (ret.speed && !sameAsFormRef('filament_retraction_speed', ret.speed)) {
    finalProfile.filament_retraction_speed = ret.speed;
    explicitOverrides.push('filament_retraction_speed');
  }

  if (Number.isFinite(Number(card.pricePerKg)) && Number(card.pricePerKg) > 0) {
    const refCost = formRefProfile ? Number(formRefProfile.filament_cost) : NaN;
    const samePrice = Number.isFinite(refCost) && Math.abs(refCost - Number(card.pricePerKg)) < 0.01;
    if (!samePrice) {
      finalProfile.filament_cost = String(Number(card.pricePerKg));
      explicitOverrides.push('filament_cost');
    }
  }

  // 第 3 步：整槽全量写入耗材键
  // - 若目标 3MF 原本存在某耗材键，必须覆写（哪怕重置为 nil 或 ""，彻底清除旧 PLA 的孔洞/轮廓补偿等残留）；
  // - 若命中本机预设 / 跨机型底座 / 系统材质预设 / 快照，全量补齐所有非 nil 键（含 fins_extrude_safe_temp、
  //   filament_flush_temp_fast、override_process_overhang_speed 等），杜绝缺失键退回 0 引发标橙。
  const CORE_ENSURE_KEYS = new Set([
    'filament_type', 'filament_vendor', 'filament_density', 'impact_strength_z',
    'filament_adhesiveness_category', 'filament_metal_stickiness', 'temperature_vitrification',
    'fins_extrude_safe_temp', 'filament_flow_ratio', 'filament_max_volumetric_speed', 'filament_cost',
    'nozzle_temperature', 'nozzle_temperature_initial_layer',
    'nozzle_temperature_range_low', 'nozzle_temperature_range_high',
    'textured_plate_temp', 'textured_plate_temp_initial_layer',
    'hot_plate_temp', 'hot_plate_temp_initial_layer',
    'cool_plate_temp', 'cool_plate_temp_initial_layer',
    'eng_plate_temp', 'eng_plate_temp_initial_layer',
    'effect_plate_temp', 'effect_plate_temp_initial_layer',
    'supertack_plate_temp', 'supertack_plate_temp_initial_layer',
    'fan_min_speed', 'fan_max_speed', 'fan_cooling_layer_time',
    'slow_down_layer_time', 'overhang_fan_speed', 'overhang_fan_threshold',
    'close_fan_the_first_x_layers', 'additional_cooling_fan_speed',
    'filament_retraction_length', 'filament_retraction_speed',
    'filament_start_gcode', 'filament_end_gcode',
  ]);
  const explicitSet = new Set(explicitOverrides);
  const writeAllResolved = !!(resolvedBase.exactPresetMatch || isRebased
    || resolvedBase.source === 'slicer-system-material' || hasSnapshot);

  const writtenKeys = [];
  for (const [k, val] of Object.entries(finalProfile)) {
    if (!FILAMENT_SLOT_KEYS.has(k)) continue;
    const existsInCfg = Object.prototype.hasOwnProperty.call(cfg, k);
    if (!existsInCfg) {
      if (val === 'nil' && !explicitSet.has(k)) continue;
      if (!writeAllResolved && !CORE_ENSURE_KEYS.has(k) && !explicitSet.has(k)) continue;
    }
    const untouchedFallback = (idx) => {
      if (k === 'nozzle_temperature' || k === 'nozzle_temperature_initial_layer'
        || k === 'nozzle_temperature_range_low' || k === 'nozzle_temperature_range_high') {
        return origNozzleAt(idx);
      }
      if (k === 'filament_cost') return '0';
      if (k.includes('_plate_temp')) return origBedAt(idx);
      const b = origSlotBaselines[idx];
      return (b && b[k] != null) ? String(b[k]) : '';
    };
    setSlotArray(cfg, k, targetSlots, totalSlots, val, untouchedFallback);
    writtenKeys.push(k);
  }

  // 第 4 步：精确对齐 filament_settings_id、filament_ids、inherits_group 与 different_settings_to_system
  const filName = String(card.name || '').trim();
  const targetSettingsId = resolvedBase.exactPresetMatch
    ? resolvedBase.presetName
    : (isRebased
        ? (filName || resolvedBase.sourcePresetName || resolvedBase.presetName)
        : (filName || resolvedBase.presetName || ('Generic ' + matFamily)));
  setSlotArray(cfg, 'filament_settings_id', targetSlots, totalSlots, targetSettingsId, 'Generic PLA');

  const targetFilId = resolvedBase.filamentId
    || String(card.slicerFilamentId || '').trim()
    || getBuiltinMaterialBaseline(matFamily).filamentId;
  if (targetFilId && (Array.isArray(cfg.filament_ids) || resolvedBase.exactPresetMatch || isRebased || hadProjectConfig)) {
    setSlotArray(cfg, 'filament_ids', targetSlots, totalSlots, targetFilId, 'GFL99');
  }

  if (Array.isArray(cfg.inherits_group)) {
    const ig = cfg.inherits_group.slice();
    while (ig.length < totalSlots + 1) ig.push('');
    const slotInheritsVal = isRebased
      ? (resolvedBase.presetName || '')
      : (resolvedBase.exactPresetMatch
          ? (resolvedBase.source === 'slicer-user' ? (resolvedBase.inherits || '') : '')
          : (resolvedBase.source === 'slicer-system-material'
              ? resolvedBase.presetName
              : String(card.slicerPresetInherits || '')));
    for (const idx of targetSlots) ig[idx + 1] = slotInheritsVal;
    cfg.inherits_group = ig;
  }

  // 若目标 3MF 原本完全没有颜色数组（纯几何 3MF），补齐耗材卡颜色；已有颜色则保留原模型涂色
  if ((!Array.isArray(cfg.filament_colour) || !cfg.filament_colour.length) && /^#[0-9a-f]{6}$/i.test(String(card.color || ''))) {
    setSlotArray(cfg, 'filament_colour', targetSlots, totalSlots, String(card.color).toUpperCase(), '#64748B');
  }

  // 精确计算 different_settings_to_system[idx + 1]（绝不继承原槽位旧 PLA 的脏 diff 列表！）
  let slotDiffList = [];
  if ((resolvedBase.exactPresetMatch || isRebased) && resolvedBase.resolvedExactProfile) {
    // 与目标基准预设逐项比对：
    // - 同机型 1:1 匹配且参数一致 → diff 为空（拓竹干净无 * 号）
    // - 跨机型换底座 → 只标出用户在原预设里改动的温度等少数项，其余全部干净！
    const ref = resolvedBase.resolvedExactProfile;
    for (const k of new Set(explicitOverrides)) {
      if (!Object.prototype.hasOwnProperty.call(finalProfile, k)) continue;
      if (ref[k] === undefined || normNumStr(finalProfile[k]) !== normNumStr(ref[k])) {
        slotDiffList.push(k);
      }
    }
  } else {
    const ref = resolvedBase.profile;
    for (const k of new Set([...explicitOverrides, ...Object.keys(cardSnapshot)])) {
      if (!Object.prototype.hasOwnProperty.call(finalProfile, k)) continue;
      if (ref[k] === undefined || normNumStr(finalProfile[k]) !== normNumStr(ref[k])) {
        slotDiffList.push(k);
      }
    }
  }
  const uniqueMod = Array.from(new Set(slotDiffList));
  const diffArr = Array.isArray(cfg.different_settings_to_system)
    ? cfg.different_settings_to_system.slice()
    : [''];
  while (diffArr.length < totalSlots + 1) diffArr.push('');
  for (const idx of targetSlots) {
    diffArr[idx + 1] = uniqueMod.join(';');
  }
  cfg.different_settings_to_system = diffArr;

  const cfgBuf = Buffer.from(JSON.stringify(cfg, null, 4), 'utf8');
  if (cfgEntry) zip.updateFile(entryName, cfgBuf);
  else zip.addFile(entryName, cfgBuf);

  fs.mkdirSync(path.dirname(out3mfPath), { recursive: true });
  const tmpOut = out3mfPath + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 7);
  try {
    zip.writeZip(tmpOut);
    try {
      fs.renameSync(tmpOut, out3mfPath);
    } catch (e) {
      if (e && (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES')) {
        try { fs.unlinkSync(out3mfPath); } catch (_) { /* ignore */ }
        fs.renameSync(tmpOut, out3mfPath);
      } else {
        throw e;
      }
    }
  } catch (e) {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) { /* ignore */ }
    throw e;
  }

  return {
    outPath: out3mfPath,
    fileName: path.basename(out3mfPath),
    replacedSlots: targetSlots.map((i) => i + 1),
    totalSlots,
    appliedCount: writtenKeys.length,
    appliedKeys: writtenKeys,
    diffKeys: uniqueMod,
    matchSource: resolvedBase.source,
    matchedPresetName: resolvedBase.presetName,
    matchedSlicer: resolvedBase.slicer || '',
    exactPresetMatch: !!resolvedBase.exactPresetMatch,
    rebasedCrossPrinter: isRebased,
    sourceModelTag: resolvedBase.sourceModelTag || '',
    targetModelTag: resolvedBase.targetModelTag || '',
    materialFamily: matFamily,
    hadProjectConfig,
  };
}

/** 给前端参数编辑器下拉联想用的词典列表 */
function listParamCatalog() {
  return Object.entries(PARAM_META).map(([key, m]) => ({
    key,
    label: m.label,
    group: m.group,
    groupLabel: GROUP_LABELS[m.group] || '其他',
    unit: m.unit || '',
    bool: !!m.bool,
    defaultValue: m.base020 || '',
    options: m.bool
      ? [{ value: '1', label: '开启' }, { value: '0', label: '关闭' }]
      : (ENUM_OPTIONS[key] ? ENUM_OPTIONS[key].slice() : null),
  }));
}

module.exports = {
  GROUP_LABELS,
  VALUE_LABELS,
  PARAM_META,
  formatParamValue,
  makeParamEntry,
  extractFrom3mf,
  exportSlicerPresetJson,
  applyPresetTo3mf,
  applyFilamentTo3mf,
  listParamCatalog,
};
