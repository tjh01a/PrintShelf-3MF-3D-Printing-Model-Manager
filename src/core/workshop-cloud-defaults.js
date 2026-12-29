'use strict';
/**
 * PrintShelf 创意工坊 · 官方公共云端默认配置、预设标签库与安全校验工具（纯 Node）。
 *
 * 开发者上线时只需把下方的 CLOUD_URL 与 CLOUD_ANON_KEY 替换为自己免费申请的
 * Supabase Project URL 与 anon public key（公开只读/限流连接信息，安全靠 RLS + RPC 保障）。
 * ⚠️ 管理员口令绝对不要写在这里或任何代码文件里！
 */
const AdmZip = require('adm-zip');

const pkg = (() => {
  try { return require('../../package.json'); } catch (_) { return { version: '1.7.0' }; }
})();

const CLOUD_DEFAULTS = {
  CLOUD_URL: 'https://diulxmpqfzwqjnqgypzg.supabase.co',
  CLOUD_ANON_KEY: 'sb_publishable_924BSK7Rgzl6FNqXkxtRbA_53r89Znp',
  WEBSITE_URL: 'https://printshelf-dn4.pages.dev',
  GITHUB_REPO: 'tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager',
  CLIENT_TAG: 'PrintShelf/' + String(pkg.version || '1.7.0'),
};

/** 预设标签库（按卡片类型分组，玩家上传/编辑时点选即加，亦支持自定义） */
const PRESET_TAGS = {
  preset: [
    '手办精细', '强韧结构', '高速省时', '无支撑', '树状支撑',
    '螺旋体填充', '防层纹', '多色省料', '防翘边',
    '0.2喷嘴', '0.4喷嘴', '拓竹A1', '拓竹P1/X1', '创想三维', '快造U1',
  ],
  filament: [
    'PLA', 'PLA+', '哑光PLA', '丝绸Silk', 'PETG',
    'ABS/ASA', 'TPU软料', '高性价比', '官方耗材', '国产平替',
    '不拉丝', '易拆支撑', '高速料',
  ],
  benchmark: [
    '小船', '拉丝回抽', '温度塔', '悬垂桥接',
    '公差间隙', '首层调平', '流量校准', '支撑测试', '15分钟快测',
  ],
};

/** 工匠ID 规则：中文 / 英文 / 数字 / 下划线 / 短横线，2~20 位 */
const PLAYER_ID_RE = /^[\u4e00-\u9fffA-Za-z0-9_-]{2,20}$/;

function validatePlayerId(raw) {
  const id = String(raw == null ? '' : raw).trim();
  if (!id) return { ok: false, id: '', error: '请先设置你的工匠ID（支持中文、英文、数字，2~20 位）' };
  if (id.length < 2 || id.length > 20) {
    return { ok: false, id, error: '工匠ID 长度需为 2~20 个字符' };
  }
  if (!PLAYER_ID_RE.test(id)) {
    return { ok: false, id, error: '工匠ID 仅支持中文、英文字母、数字、下划线(_)或短横线(-)，不能包含空格或特殊符号' };
  }
  return { ok: true, id, error: '' };
}

/** 禁止出现在 3MF 压缩包内的危险可执行/脚本/富文本扩展名，并辅以安全扩展名白名单（防伪装病毒） */
const DANGEROUS_EXT_RE = /\.(exe|dll|bat|cmd|ps1|psm1|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|scr|msi|msp|com|pif|hta|jar|sh|lnk|reg|sys|cpl|inf|msc|svg|html?|xhtml|mht|mhtml|chm|py|rb|php|asp|aspx|jsp|iso|img|docm|xlsm|pptm|apk|dmg)$/i;
const SAFE_3MF_EXT_RE = /\.(xml|rels|model|3dmodel|config|json|png|jpe?g|webp|gif|bmp|gcode|gco|g|txt|md|md5|sha256|cfg|ini|stl|obj|ply|pdf|csv|ya?ml|bbl|bin|dat|info|lock|profile|preset)$/i;
const SAFE_NO_EXT_RE = /(?:^|\/)(?:license|readme|notice|authors|copying|\.[^/]+)$/i;
const MAX_3MF_ENTRIES = 600;
const MAX_3MF_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

/**
 * 3MF 文件上传前 / 下载后安全体检：
 *   1) 必须是合法 ZIP 且包含 [Content_Types].xml 与 3D/*.model；
 *   2) 禁止路径穿越（../、绝对路径、空字节）；
 *   3) 仅允许标准 3MF / 切片 / 媒体白名单扩展名，彻底拦截可执行/脚本/HTML/SVG；
 *   4) 限制解压总大小与条目数（防 ZIP 炸弹）。
 */
function inspect3mfSecurity(filePathOrBuf) {
  let zip;
  try {
    zip = new AdmZip(filePathOrBuf);
  } catch (_) {
    return { ok: false, error: '不是有效的 3MF 压缩包，已拒绝处理' };
  }
  const entries = zip.getEntries();
  if (!entries.length || entries.length > MAX_3MF_ENTRIES) {
    return { ok: false, error: '3MF 内部条目数异常，已拒绝处理' };
  }
  let hasContentTypes = false;
  let hasModel = false;
  let totalUncompressed = 0;

  for (const e of entries) {
    const rawName = String(e.entryName || '');
    const norm = rawName.replace(/\\/g, '/');
    if (norm.includes('\0') || norm.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(norm) || /^[A-Za-z]:/.test(norm)) {
      return { ok: false, error: '检测到非法路径条目，疑似恶意压缩包，已拦截' };
    }
    if (!e.isDirectory) {
      if (DANGEROUS_EXT_RE.test(norm)) {
        return { ok: false, error: '检测到可执行/脚本文件（' + norm + '），疑似病毒包，已拦截' };
      }
      const base = norm.slice(norm.lastIndexOf('/') + 1);
      if (base.includes('.')) {
        if (!SAFE_3MF_EXT_RE.test(norm) && !SAFE_NO_EXT_RE.test(norm)) {
          return { ok: false, error: '检测到不受支持的文件类型（' + norm + '），已安全拦截' };
        }
      } else if (!SAFE_NO_EXT_RE.test(norm)) {
        return { ok: false, error: '检测到未知无后缀条目（' + norm + '），已安全拦截' };
      }
    }
    const low = norm.toLowerCase();
    if (low === '[content_types].xml') hasContentTypes = true;
    if (low.startsWith('3d/') && low.endsWith('.model')) hasModel = true;
    const sz = Number(e.header && e.header.size) || 0;
    totalUncompressed += sz;
    if (totalUncompressed > MAX_3MF_UNCOMPRESSED_BYTES) {
      return { ok: false, error: '3MF 解压体积超过安全上限（200MB），已拦截' };
    }
  }
  if (!hasContentTypes || !hasModel) {
    return { ok: false, error: '缺少标准 3MF 模型结构（[Content_Types].xml 或 3D/*.model），已拒绝' };
  }
  return { ok: true, entryCount: entries.length };
}

/** 校验图片真实文件头（仅放行 PNG / JPEG / WebP，彻底拒绝 SVG / HTML / EXE 伪装） */
function sniffSafeImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
    return { ext: '.png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  // WebP: RIFF....WEBP
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

module.exports = {
  CLOUD_DEFAULTS,
  PRESET_TAGS,
  PLAYER_ID_RE,
  validatePlayerId,
  inspect3mfSecurity,
  sniffSafeImageMime,
};
