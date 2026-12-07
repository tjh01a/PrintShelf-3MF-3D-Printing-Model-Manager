'use strict';
/**
 * 外链白名单（SEC-01）。
 *
 * 背景：导入的索引、旧版本数据、渲染层传值都不可信。来源字段曾经可以被写成
 * `file:///C:/Windows/win.ini` 之类，再被直接交给 `shell.openExternal`。
 * 这里统一做两件事：
 *   1. safeWebUrl —— 只放行公网 http/https 网页，拒绝 file/javascript/data/自定义协议、
 *      内网地址、带账号密码的 URL 和超长串。通用「打开网页」入口用它。
 *   2. trustedSourceUrl —— 在 safeWebUrl 基础上再要求是受支持模型平台的作品页。
 *      自动回填/导入的来源字段用它，避免把任意网页当成模型来源。
 *
 * 纯 Node，无 electron 依赖，主进程与单测共用。
 */
const { isModelPage } = require('./model3mf');

const MAX_URL_LENGTH = 2048;

// 产品支持清单：自动来源只认这些站点的作品页路径（isModelPage 里逐站有正则）
const SUPPORTED_HOSTS = new Set([
  'makerworld.com', 'makerworld.com.cn',
  'printables.com', 'thingiverse.com', 'cults3d.com',
  'myminifactory.com', 'thangs.com',
]);

function baseHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '');
}

/** 内网/环回/IP 字面量：来源链接不需要，也避免被当成内网探测入口 */
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (parts.some((n) => n > 255)) return true;
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    return true; // 公网 IP 也直接拒：来源应当是域名作品页
  }
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h.includes(':')) return true; // IPv6 字面量
  if (!h.includes('.')) return true; // 内网短名
  if (!/^[a-z0-9.-]+$/.test(h)) return true;
  return false;
}

/**
 * @returns {string|null} 规范化后的 http/https 地址；不合法一律 null
 */
function safeWebUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > MAX_URL_LENGTH) return null;
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password) return null;
  if (isPrivateHost(u.hostname)) return null;
  return u.toString();
}

/**
 * 自动来源专用：必须是受支持平台的作品页。
 * @returns {string|null}
 */
function trustedSourceUrl(raw) {
  const s = safeWebUrl(raw);
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  if (!SUPPORTED_HOSTS.has(baseHost(u.hostname))) return null;
  return isModelPage(s) ? s : null;
}

/**
 * 清理一条记录上的来源字段（导入/打开前都调用）。
 * - sourceUrls 只保留 cn/global 两个键里的合法作品页
 * - 自动填的 sourceUrl 不合法就清空并去掉自动标记；用户手填的不合法也清空（避免留着坏值）
 * @returns {{changed: boolean, dropped: string[]}}
 */
function sanitizeRecordSources(rec) {
  const dropped = [];
  let changed = false;
  if (!rec || typeof rec !== 'object') return { changed, dropped };

  const urls = rec.sourceUrls;
  if (urls && typeof urls === 'object' && !Array.isArray(urls)) {
    const next = {};
    for (const key of Object.keys(urls)) {
      const v = urls[key];
      if (v == null || v === '') continue;
      if (key !== 'cn' && key !== 'global') {
        dropped.push(key + ':' + String(v).slice(0, 120));
        continue;
      }
      const ok = trustedSourceUrl(v);
      if (ok) next[key] = ok;
      else dropped.push(key + ':' + String(v).slice(0, 120));
    }
    const same = Object.keys(next).length === Object.keys(urls).length
      && Object.keys(next).every((k) => next[k] === urls[k]);
    if (!same) {
      changed = true;
      if (Object.keys(next).length) rec.sourceUrls = next;
      else delete rec.sourceUrls;
    }
  }

  if (rec.sourceUrl != null && rec.sourceUrl !== '') {
    const ok = safeWebUrl(rec.sourceUrl);
    const trusted = trustedSourceUrl(ok);
    // 手填链接允许非平台网页；但自动来源必须是作品页
    const acceptable = rec.sourceUrlAuto === true ? trusted : (trusted || ok);
    if (!acceptable) {
      dropped.push('sourceUrl:' + String(rec.sourceUrl).slice(0, 120));
      rec.sourceUrl = '';
      if (rec.sourceUrlAuto) rec.sourceUrlAuto = false;
      changed = true;
    } else {
      rec.sourceUrl = acceptable;
    }
  }
  return { changed, dropped };
}

module.exports = {
  MAX_URL_LENGTH, SUPPORTED_HOSTS,
  safeWebUrl, trustedSourceUrl, sanitizeRecordSources, isPrivateHost,
};
