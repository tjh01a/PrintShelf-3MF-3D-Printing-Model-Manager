'use strict';
/**
 * 按模型归组（纯函数，可在渲染层与 Node 单测直接 import）。
 *
 * 非破坏性版本折叠：绝不删除任何文件，仅把同一模型的多个版本在网格里叠放成一张卡。
 * 归组优先级：
 *   1. 手动拆出：modelGroupId === '__solo__' -> 独立单卡
 *   2. 手动合并：modelGroupId 非空 -> 同 manual:<id>
 *   3. 自动同款变体：variantGroup 非空 -> 同 var:<variantGroup>
 *   4. 相似名称归一化：剥离尾部的副本编号 / 版本号 / 分件销钉 / 耗材参数后缀
 */

const GENERIC_BASE_NAMES = new Set([
  '模型', '多色打印', '多色', '打印', '测试', '未命名', '手办', '分件', '摆件', '零件', '配件', '打印件', '新建模型',
  'model', 'models', 'test', 'print', '3mf', 'stl', 'glb', 'untitled', 'sample', 'demo', 'new', 'copy', 'figure', 'part',
]);

/** 按名称自动归组时的文件体积最大倍率（避免名字偶然相同但体积差 2-3 倍的不同模型误合） */
const NAME_GROUP_MAX_SIZE_RATIO = 1.65;

const SUFFIX_PATTERNS = [
  // 括号尾巴：(1)、(2)、（副本）、(已拆分版本)、【销钉版】、[v2]
  /\s*[（(\[【][^）)\]】]{1,24}[）)\]】]\s*$/u,
  // 创意工坊导入耗材/参数生成副本后缀：_Bambu PETG ... / _0.16mm ... / _手办...（含 @BBL 标记）
  /\s*[_+\-]\s*[^_+\-]*@BBL[^\s]*.*$/i,
  /\s*[_+\-]\s*(?:Bambu|Generic|JAYO|eSUN|Polymaker|Sunlu)\s+(?:PLA|PETG|ABS|ASA|TPU|PC|PA)\b.*$/i,
  // 常见打印/分件版本尾巴：+销钉版 / _加销钉版 / _PinCraft / _v2 / _分件 / _无支撑 / _多色 / _高精 / _优化
  /\s*[_+\-\s]\s*(?:v\d+(?:\.\d+)?|ver\d+|rev\d+|r\d+|pincraft|copy|final|fixed|repaired|ok|new|old|test|副本|复制|测试|终版|最终版|精修|修正|改进|优化|加强|加厚|加粗|空心|实心|切片|白膜|上色|底座|(?:加|无)?销钉版?|(?:已|未)?(?:分件|拆分)版?|(?:多色|单色)版?|(?:无|带|有)?支撑(?:优化)?版?|高精版?|快速版?|标准版?|\d+版|版\d*)$/iu,
  // 尾部纯分隔加数字（如 -1、_2、_01），但保留像 A1 / U1 这种紧贴字母的型号
  /\s*[_+\-]\s*\d{1,3}$/,
];

/** 从标题或文件名提取用于归组的模型基础名（保留原大小写用于展示） */
export function modelBaseName(rawName) {
  let s = String(rawName || '')
    .trim()
    .replace(/\.(gcode\.3mf|3mf|stl|glb|obj)$/i, '')
    .trim();
  if (!s) return '';
  for (let guard = 0; guard < 8; guard++) {
    let next = s;
    for (const re of SUFFIX_PATTERNS) {
      const candidate = next.replace(re, '').trim();
      // 防止剥空或只剩 1 个字符误伤短文件名
      if (candidate.length >= 2 && candidate !== next) {
        next = candidate;
      }
    }
    if (next === s) break;
    s = next;
  }
  return s.replace(/[\s_+\-]+$/g, '').trim();
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[\s_+\-.]+/g, '');
}

/** 计算单条模型记录的归组键与来源类型 */
export function groupKeyOf(m) {
  if (!m || !m.id) return { key: 'solo:unknown', source: 'solo', label: '' };
  if (m.modelGroupId === '__solo__') {
    return { key: 'solo:' + m.id, source: 'solo', label: m.title || m.fileName || '' };
  }
  if (m.modelGroupId && typeof m.modelGroupId === 'string') {
    return {
      key: 'manual:' + m.modelGroupId,
      source: 'manual',
      label: m.modelGroupName || modelBaseName(m.title || m.fileName) || m.title || m.fileName || '',
    };
  }
  if (m.variantGroup && typeof m.variantGroup === 'string') {
    return {
      key: 'var:' + m.variantGroup,
      source: 'variant',
      label: modelBaseName(m.title || m.fileName) || m.title || m.fileName || '',
    };
  }
  const base = modelBaseName(m.title || m.fileName);
  const nk = normKey(base);
  if (nk.length >= 2 && !GENERIC_BASE_NAMES.has(nk) && !GENERIC_BASE_NAMES.has(base.toLowerCase())) {
    return { key: 'name:' + nk, source: 'name', label: base };
  }
  return { key: 'solo:' + m.id, source: 'solo', label: m.title || m.fileName || '' };
}

/** 为组内每个文件提取直观的简短版本名（若用户已填 versionLabel 则优先用它） */
export function suggestVersionLabel(m, groupName) {
  if (!m) return '';
  const manual = String(m.versionLabel || '').trim();
  if (manual) return manual;
  const raw = String(m.title || m.fileName || '').replace(/\.(gcode\.3mf|3mf|stl|glb|obj)$/i, '').trim();
  const g = String(groupName || '').trim();
  if (g && raw.length > g.length && raw.toLowerCase().startsWith(g.toLowerCase())) {
    const rest = raw.slice(g.length).replace(/^[\s_+\-]+/, '').trim();
    if (rest) return rest;
  }
  return raw || m.fileName || '默认版本';
}

/**
 * 把完整 items 列表按模型归组。
 * @param {Array} items        当前查询结果（顺序已按用户排序）
 * @param {Object} activeMap   { [groupKey]: modelId } 用户在叠放卡上手动切过的当前版本
 */
export function buildModelGroups(items, activeMap = {}) {
  const list = Array.isArray(items) ? items : [];
  const order = [];
  const buckets = new Map();

  for (const m of list) {
    if (!m || !m.id) continue;
    const info = groupKeyOf(m);
    let g = buckets.get(info.key);
    if (!g) {
      g = {
        key: info.key,
        source: info.source,
        isManual: info.source === 'manual',
        name: info.label || m.title || m.fileName || '',
        members: [],
      };
      buckets.set(info.key, g);
      order.push(g);
    }
    if (m.modelGroupName && !g._hasExplicitName) {
      g.name = m.modelGroupName;
      g._hasExplicitName = true;
    }
    g.members.push(m);
  }

  /**
   * 按名称自动归组的桶再做一次「文件大小相近」拆分（锚点比值 <= 1.65）：
   * 同一模型的不同版本（如加销钉/改支撑/换耗材）体积相近，
   * 而恰好重名的完全不同模型（如 9.6MB vs 29.7MB）体积悬殊，自动拆开避免误合。
   * 手动合并（manual）与几何/缩略图指纹变体（variant）不受体积限制。
   */
  const finalOrder = [];
  for (const g of order) {
    if (g.source !== 'name' || g.members.length < 2) {
      finalOrder.push(g);
      continue;
    }
    const idxMap = new Map(g.members.map((m, i) => [m.id, i]));
    const bySize = g.members.slice().sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
    const clusters = [];
    for (const m of bySize) {
      const sz = Number(m.size) || 0;
      const last = clusters[clusters.length - 1];
      if (!last) {
        clusters.push({ minSize: sz, members: [m] });
        continue;
      }
      // 双方都有有效文件大小时才做倍率门限；任一方未知大小（0）保持同组
      if (sz > 0 && last.minSize > 0 && (sz / last.minSize) > NAME_GROUP_MAX_SIZE_RATIO) {
        clusters.push({ minSize: sz, members: [m] });
      } else {
        if (last.minSize <= 0 && sz > 0) last.minSize = sz;
        last.members.push(m);
      }
    }
    if (clusters.length === 1) {
      finalOrder.push(g);
    } else {
      // 按各子簇在原排序中最靠前的成员位置保持列表顺序
      const subGroups = clusters.map((c, ci) => {
        c.members.sort((a, b) => (idxMap.get(a.id) || 0) - (idxMap.get(b.id) || 0));
        return {
          key: c.members.length === 1 ? ('solo:' + c.members[0].id) : (g.key + '#s' + ci),
          source: c.members.length === 1 ? 'solo' : 'name',
          isManual: false,
          name: g.name,
          members: c.members,
          _firstIdx: idxMap.get(c.members[0].id) || 0,
        };
      });
      subGroups.sort((a, b) => a._firstIdx - b._firstIdx);
      for (const sg of subGroups) {
        delete sg._firstIdx;
        finalOrder.push(sg);
      }
    }
  }

  const repItems = [];
  const groupByRepId = new Map();
  const groupByKey = new Map();
  const groupByItemId = new Map();

  for (const g of finalOrder) {
    delete g._hasExplicitName;
    const pickedId = activeMap && activeMap[g.key];
    const rep = (pickedId && g.members.find((x) => x.id === pickedId)) || g.members[0];
    g.repId = rep.id;
    g.count = g.members.length;
    repItems.push(rep);
    groupByRepId.set(rep.id, g);
    groupByKey.set(g.key, g);
    for (const mem of g.members) groupByItemId.set(mem.id, g);
  }

  return {
    items: repItems,
    groupByRepId,
    groupByKey,
    groupByItemId,
    totalGroups: repItems.length,
    totalFiles: list.length,
  };
}
