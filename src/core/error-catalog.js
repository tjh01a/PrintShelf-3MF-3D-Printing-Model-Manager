'use strict';
/**
 * PrintShelf · 打印异常分类器（纯 Node，无 Electron 依赖）。
 *
 * 将拓竹（Bambu Lab MQTT print_error / HMS）与快造/Klipper（Moonraker print_stats.message / webhooks）
 * 统一归类为 6 大可读类别，附带简短排查建议：
 *   filament | thermal | motion | calibration | cancelled | other
 */

const CATEGORIES = {
  filament: {
    key: 'filament',
    label: '断料/送料',
    tip: '检查耗材是否用完、缠绕、断料传感器触发，或 AMS/四头送料口是否打滑堵塞。',
  },
  thermal: {
    key: 'thermal',
    label: '温控异常',
    tip: '检查喷嘴/热床热敏电阻、加热棒接线与硅胶套，避免风道直吹导致控温波动。',
  },
  motion: {
    key: 'motion',
    label: '运动/限位',
    tip: '检查皮带松紧、轨道异物、切片尺寸是否超出打印范围或喷嘴是否发生碰撞。',
  },
  calibration: {
    key: 'calibration',
    label: '调平/校准',
    tip: '清洁热床板与喷嘴残料，重新执行自动热床调平或首层/流量校准。',
  },
  cancelled: {
    key: 'cancelled',
    label: '已取消',
    tip: '任务被手动停止或取消，通常并非硬件故障。',
  },
  other: {
    key: 'other',
    label: '其他异常',
    tip: '查看原始错误码或设备屏幕提示，必要时检查网络/SD卡与最新日志。',
  },
};

const KEYWORD_RULES = [
  {
    category: 'cancelled',
    re: /cancel|abort|stopped\s+by\s+user|user\s+stop|已取消|手动停止/i,
  },
  {
    category: 'filament',
    re: /filament|runout|run\s*out|ams|extrud(?:er|ing)\s*(?:clog|jam|fail|load|unload)|clog|tangle|spool|feed\s*fail|retr?act|断料|缺料|堵头|退料|进料|送料|缠料/i,
  },
  {
    category: 'thermal',
    re: /heater|thermal|temperature|temp(?:erature)?\s*(?:runaway|drop|high|low|err)|thermistor|hotend|heatbed|heated\s*bed|heating\s*at\s*expected|adc\s*out\s*of\s*range|温控|温度|热床|热敏|加热/i,
  },
  {
    category: 'calibration',
    re: /bed\s*mesh|leveling|bed\s*level|probe|z[_\s-]*offset|lidar|flow\s*cal|first\s*layer|spaghetti|resonance|vibration|调平|校准|探针|炒面/i,
  },
  {
    category: 'motion',
    re: /move\s*out\s*of\s*range|homing|endstop|step(?:per)?|motor|belt|collision|hit|tmc|klipper\s*shutdown|mcu\s*shutdown|归零|限位|超限|电机|碰撞|步进/i,
  },
];

/** 拓竹常见 print_error / HMS 前缀粗分类（兼容 0xXXXXXXXX 与 16/32 位 HMS attr） */
function classifyBambuCode(codeRaw, hmsList) {
  const candidates = [];
  const normList = [];
  const c = Number(codeRaw);
  if (Number.isFinite(c) && c > 0) {
    const hex = '0x' + (c >>> 0).toString(16).toUpperCase().padStart(8, '0');
    candidates.push(hex);
    normList.push(hex.slice(2));
  } else if (typeof codeRaw === 'string' && codeRaw.trim() && codeRaw !== '0') {
    const raw = codeRaw.trim().toUpperCase();
    candidates.push(raw);
    normList.push(raw.replace(/^0X/, '').replace(/_/g, ''));
  }

  if (Array.isArray(hmsList)) {
    for (const h of hmsList) {
      if (!h || typeof h !== 'object') continue;
      const attr = Number(h.attr);
      const code = Number(h.code);
      if (Number.isFinite(attr) && Number.isFinite(code)) {
        const aHex = (attr >>> 0).toString(16).toUpperCase().padStart(attr > 0xffff ? 8 : 4, '0');
        const cHex = (code >>> 0).toString(16).toUpperCase().padStart(code > 0xffff ? 8 : 4, '0');
        candidates.push('HMS_' + aHex + '_' + cHex);
        normList.push(aHex + cHex);
      }
    }
  }
  if (!candidates.length) return { category: null, code: '' };

  const joined = normList.join(' ');
  // 拓竹 print_error / HMS 统一去下划线后按前缀匹配：
  // 0300400C / 05004003 / 0500400E / 0500040000010007 = 用户取消或停止
  // 07xx / 1200 / 0C000300 = AMS / 断料 / 堵头
  // 030001xx / 030002xx = 加热 / 温控
  // 03000A/0B/0D/0E = 运动 / 归零 / 限位
  // 03000C / 0300400x / 0C00 = 调平 / 校准 / 炒面检测
  let category = null;
  if (/(?:^|\s)(?:0300400C|05004003|0500400E|0500040000010007)/i.test(joined)) category = 'cancelled';
  else if (/(?:^|\s)(?:07[0-9A-F]{2}|1200|0C00030000020004)/i.test(joined)) category = 'filament';
  else if (/(?:^|\s)(?:030001|030002)/i.test(joined)) category = 'thermal';
  else if (/(?:^|\s)(?:03000[ABDE])/i.test(joined)) category = 'motion';
  else if (/(?:^|\s)(?:03000C|0300400|0C00)/i.test(joined)) category = 'calibration';

  return { category, code: candidates[0] };
}

/**
 * 统一分类入口。
 * @param {{ errorCode?: string|number, errorDetail?: string, hms?: Array }} input
 * @returns {{ category: string, label: string, code: string, detail: string, tip: string }}
 */
function classifyError(input = {}) {
  const detail = String(input.errorDetail || input.message || '').trim();
  const bambu = classifyBambuCode(input.errorCode, input.hms);
  let catKey = bambu.category;

  if (!catKey && detail) {
    for (const rule of KEYWORD_RULES) {
      if (rule.re.test(detail)) {
        catKey = rule.category;
        break;
      }
    }
  }
  if (!catKey) catKey = 'other';
  const meta = CATEGORIES[catKey] || CATEGORIES.other;
  return {
    category: meta.key,
    label: meta.label,
    code: bambu.code || (input.errorCode && String(input.errorCode) !== '0' ? String(input.errorCode) : ''),
    detail,
    tip: meta.tip,
  };
}

function categoryMeta(key) {
  return CATEGORIES[key] || CATEGORIES.other;
}

module.exports = {
  CATEGORIES,
  CATEGORY_KEYS: Object.keys(CATEGORIES),
  classifyError,
  categoryMeta,
};
