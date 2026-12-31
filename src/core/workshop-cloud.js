'use strict';
/**
 * 创意工坊 · 云端广场适配层（纯 Node，零外部依赖）。
 *
 * 架构特性（v2）：
 *   - 默认内置官方免费 Supabase 连接（src/core/workshop-cloud-defaults.js），玩家免配置直接可用；
 *   - 玩家只需设置自己的工坊 ID（中文/英文/数字 2~20 位，类似身份证）即可上传/下载；
 *   - 图片上传前自动压缩并严格校验魔数与 ≤ 950KB 上限（对接 workshop-img 1MB 白名单桶）；
 *   - 3MF 测试件上传前与下载后双重安全体检（拦截任何 exe/脚本/路径穿越，对接 workshop-3mf 15MB 桶）；
 *   - 所有发布必须经过带频控/校验的 publish_workshop_card RPC；
 *   - 支持一人一票点赞/点踩（vote_workshop_card）、TAG 筛选、按 ID 拉取单卡（printshelf:// 唤起）；
 *   - 支持开发者管理员口令校验与一键下架/删除（口令不存任何代码，只在运行时传给安全 RPC）。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const {
  CLOUD_DEFAULTS,
  validatePlayerId,
  inspect3mfSecurity,
  sniffSafeImageMime,
} = require('./workshop-cloud-defaults');
const { sanitizeFilamentProfile } = require('./slicer-presets');

const DEFAULT_TIMEOUT_MS = 12000;
const MAX_CLOUD_IMAGE_BYTES = 950 * 1024;          // 950 KB 客户端硬上限（服务端桶限 1 MB）
const MAX_CLOUD_MODEL_BYTES = 15 * 1024 * 1024;    // 15 MB 服务端桶硬上限
const MAX_CLOUD_PAYLOAD_BYTES = 32768;             // 32 KB 载荷硬上限（对齐 RPC）
const BUCKET_IMG = 'workshop-img';
const BUCKET_3MF = 'workshop-3mf';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function cleanBaseUrl(url) {
  const s = String(url || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal)) return '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch (_) {
    return '';
  }
}

async function fetchJson(fetchFn, url, opts = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
    if (!res.ok) {
      const msg = (json && (json.message || json.error || json.hint)) || text || ('HTTP ' + res.status);
      throw new Error(String(msg).slice(0, 220));
    }
    return json;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('连接云端打印工坊超时，请检查网络');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBuffer(fetchFn, url, { timeoutMs = 30000, maxBytes = MAX_CLOUD_MODEL_BYTES } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let overflowed = false;
  try {
    const res = await fetchFn(url, { signal: ctrl.signal, redirect: 'error' });
    if (!res.ok) throw new Error('下载云端附件失败（HTTP ' + res.status + '）');
    const cl = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN;
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error('云端附件体积超出安全上限');
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = Buffer.from(value);
        total += part.length;
        if (total > maxBytes) {
          overflowed = true;
          try { await reader.cancel(); } catch (_) { /* ignore */ }
          ctrl.abort();
          throw new Error('云端附件体积超出安全上限');
        }
        chunks.push(part);
      }
      return Buffer.concat(chunks, total);
    }
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > maxBytes) throw new Error('云端附件体积超出安全上限');
    return buf;
  } catch (e) {
    if (overflowed) throw new Error('云端附件体积超出安全上限');
    if (e && e.name === 'AbortError') throw new Error('下载云端附件超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

class WorkshopCloudClient {
  constructor({ getConfig, fetchImpl = null, compressImage = null } = {}) {
    this._getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    // 注入 Electron net.fetch 可自动继承系统代理，单测回退全局 fetch
    this._fetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args);
    // 可选注入 Electron nativeImage 压缩器：(buf) => { buf, ext, mime }
    this._compressImage = typeof compressImage === 'function' ? compressImage : null;
    this._inFlightPublish = new Map();
    this._inFlightDownload = new Map();
  }

  _cfg() {
    const raw = this._getConfig() || {};
    const customUrl = cleanBaseUrl(raw.cloudUrl || '');
    const customKey = String(raw.cloudAnonKey || '').trim();
    const envUrl = cleanBaseUrl(process.env.PRINTSHELF_WORKSHOP_URL || '');
    const envKey = String(process.env.PRINTSHELF_WORKSHOP_ANON_KEY || '').trim();
    const defUrl = cleanBaseUrl(CLOUD_DEFAULTS.CLOUD_URL || '');
    const defKey = String(CLOUD_DEFAULTS.CLOUD_ANON_KEY || '').trim();

    let url = '', anonKey = '', usingDefault = false;
    if (customUrl && customKey) {
      url = customUrl; anonKey = customKey;
    } else if (envUrl && envKey) {
      url = envUrl; anonKey = envKey;
    } else if (defUrl && defKey) {
      url = defUrl; anonKey = defKey; usingDefault = true;
    }
    return {
      url,
      anonKey,
      configured: !!(url && anonKey),
      usingDefault,
      websiteUrl: CLOUD_DEFAULTS.WEBSITE_URL,
      githubRepo: CLOUD_DEFAULTS.GITHUB_REPO,
    };
  }

  status() {
    const c = this._cfg();
    return {
      configured: c.configured,
      usingDefault: c.usingDefault,
      provider: 'supabase',
      url: c.url,
      websiteUrl: c.websiteUrl,
      githubRepo: c.githubRepo,
    };
  }

  _headers(anonKey, extra = {}) {
    const h = {
      apikey: anonKey,
      'x-ps-client': CLOUD_DEFAULTS.CLIENT_TAG,
      ...extra,
    };
    // 新版 sb_publishable_ 密钥只需 apikey 头；旧版 JWT anon key 需同时带 Bearer
    if (!String(anonKey || '').startsWith('sb_publishable_')) {
      h.Authorization = 'Bearer ' + anonKey;
    }
    return h;
  }

  _publicAssetUrl(baseUrl, bucket, storagePath) {
    if (!storagePath) return '';
    const raw = String(storagePath).trim();
    if (!raw || raw.includes('..') || raw.includes('\\') || /[?#\s]/.test(raw)) return '';
    let baseOrigin = '';
    try { baseOrigin = new URL(baseUrl).origin; } catch (_) { return ''; }
    const expectedPrefix = `/storage/v1/object/public/${bucket}/`;
    if (/^https?:\/\//i.test(raw)) {
      try {
        const u = new URL(raw);
        if (u.origin !== baseOrigin) return '';
        if (!u.pathname.startsWith(expectedPrefix) || u.pathname.length <= expectedPrefix.length) return '';
        return u.origin + u.pathname;
      } catch (_) {
        return '';
      }
    }
    const clean = raw.replace(/^\/+/, '');
    if (!/^[A-Za-z0-9._/-]+$/.test(clean)) return '';
    if (clean.startsWith(bucket + '/')) {
      return `${baseUrl}/storage/v1/object/public/${clean}`;
    }
    // 若传入了其他桶前缀则拒绝（防止越桶）
    if (clean.startsWith(BUCKET_IMG + '/') || clean.startsWith(BUCKET_3MF + '/')) {
      return '';
    }
    return `${baseUrl}/storage/v1/object/public/${bucket}/${clean}`;
  }

  async _prepareCloudImage(rawBuf) {
    let buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
    const initialMime = sniffSafeImageMime(buf);
    if (!initialMime) {
      throw new Error('图片格式无效，仅允许 PNG / JPG / WebP（已拦截非图片文件）');
    }
    let ext = initialMime.ext;
    let mime = initialMime.mime;

    if (this._compressImage) {
      try {
        const res = await this._compressImage(buf);
        if (res && Buffer.isBuffer(res.buf) && res.buf.length > 0) {
          const checked = sniffSafeImageMime(res.buf);
          if (checked) {
            buf = res.buf;
            ext = checked.ext;
            mime = checked.mime;
          }
        }
      } catch (_) { /* 压缩器不可用时走原始缓冲继续做体积硬检 */ }
    }

    if (buf.length > MAX_CLOUD_IMAGE_BYTES) {
      throw new Error('图片压缩后仍超过 950KB 云端限制，请更换小图后重试');
    }
    return { buf, ext, mime };
  }

  async _uploadAsset(baseUrl, anonKey, bucket, storagePath, buf, contentType) {
    const endpoint = `${baseUrl}/storage/v1/object/${bucket}/${storagePath}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45000);
    try {
      const res = await this._fetch(endpoint, {
        method: 'POST',
        headers: {
          ...this._headers(anonKey),
          'Content-Type': contentType,
          'x-upsert': 'true',
        },
        body: buf,
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error('上传附件失败（' + res.status + '）：' + t.slice(0, 160));
      }
      return this._publicAssetUrl(baseUrl, bucket, storagePath);
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('上传附件超时');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  _mapRow(url, row) {
    if (!row || typeof row !== 'object') return null;
    const rawPayload = (row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)) ? row.payload : {};
    // 清洗云端不可信 payload，剔除任何本地附件路径或内部状态字段，防止覆盖
    const payload = { ...rawPayload };
    delete payload.id;
    delete payload.cloudId;
    delete payload.source;
    delete payload.image;
    delete payload.compareImage;
    delete payload.modelFile;
    delete payload.coverUrl;
    delete payload.compareUrl;
    delete payload.modelUrl;
    delete payload.isMine;
    delete payload.cloudStatus;
    delete payload.deviceToken;
    delete payload.device_token;

    if (Array.isArray(payload.diffParams)) {
      payload.diffParams = payload.diffParams
        .filter((p) => p && typeof p === 'object' && !Array.isArray(p) && typeof p.key === 'string' && p.key.trim())
        .slice(0, 120)
        .map((p) => ({
          ...p,
          key: String(p.key).trim().slice(0, 80),
          label: p.label != null ? String(p.label).slice(0, 60) : String(p.key).slice(0, 60),
          value: p.value != null ? String(p.value).slice(0, 120) : '',
          displayValue: p.displayValue != null ? String(p.displayValue).slice(0, 120) : (p.value != null ? String(p.value).slice(0, 120) : ''),
        }));
    } else if (payload.diffParams != null) {
      payload.diffParams = [];
    }
    if (payload.color != null) {
      const c = String(payload.color).trim();
      payload.color = HEX_COLOR_RE.test(c) ? c.toUpperCase() : '#64748B';
    }
    if (payload.cardStyle && typeof payload.cardStyle === 'object' && !Array.isArray(payload.cardStyle)) {
      const acc = String(payload.cardStyle.accent || '').trim();
      const cs = payload.cardStyle;
      const coverFit = cs.coverFit === 'contain' ? 'contain' : 'cover';
      const sc = Number(cs.coverScale);
      const cx = Number(cs.coverX);
      const cy = Number(cs.coverY);
      payload.cardStyle = {
        ...cs,
        accent: HEX_COLOR_RE.test(acc) ? acc.toUpperCase() : '#4F46E5',
        coverFit,
        coverScale: Number.isFinite(sc) ? Math.max(0.5, Math.min(3, Math.round(sc * 100) / 100)) : 1,
        coverX: Number.isFinite(cx) ? Math.max(-100, Math.min(100, Math.round(cx * 10) / 10)) : 0,
        coverY: Number.isFinite(cy) ? Math.max(-100, Math.min(100, Math.round(cy * 10) / 10)) : 0,
      };
    }

    if (payload.rawFilamentProfile != null) {
      payload.rawFilamentProfile = sanitizeFilamentProfile(payload.rawFilamentProfile);
    }
    if (payload.slicerPresetName != null) {
      payload.slicerPresetName = String(payload.slicerPresetName).trim().slice(0, 100);
    }
    if (payload.slicerPresetInherits != null) {
      payload.slicerPresetInherits = String(payload.slicerPresetInherits).trim().slice(0, 120);
    }
    if (payload.slicerFilamentId != null) {
      payload.slicerFilamentId = String(payload.slicerFilamentId).trim().slice(0, 24);
    }

    const tags = Array.isArray(row.tags) && row.tags.length
      ? row.tags
      : (Array.isArray(payload.tags) ? payload.tags : []);
    return {
      ...payload,
      id: String(row.id),
      cloudId: String(row.id),
      kind: row.kind,
      name: row.name,
      author: row.author || '社区工匠',
      tags: tags.map((t) => String(t == null ? '' : t).trim().slice(0, 24)).filter(Boolean).slice(0, 8),
      source: 'cloud',
      coverUrl: row.cover_url ? this._publicAssetUrl(url, BUCKET_IMG, row.cover_url) : '',
      compareUrl: row.compare_url ? this._publicAssetUrl(url, BUCKET_IMG, row.compare_url) : '',
      modelUrl: row.model_url ? this._publicAssetUrl(url, BUCKET_3MF, row.model_url) : '',
      likes: Number(row.likes) || 0,
      dislikes: Number(row.dislikes) || 0,
      downloads: Number(row.downloads) || 0,
      createdAt: row.created_at ? Date.parse(row.created_at) : Date.now(),
    };
  }

  /** 测试云端连接 */
  async testConnection() {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    await fetchJson(this._fetch, `${url}/rest/v1/workshop_cards?select=id&limit=1`, {
      headers: this._headers(anonKey),
    });
    return { ok: true, url };
  }

  /** 向云端校验并认领玩家工坊 ID（若云端尚未配置则仅做本地规则校验） */
  async claimIdentity(playerId, deviceToken) {
    const v = validatePlayerId(playerId);
    if (!v.ok) throw new Error(v.error);
    const { url, anonKey, configured } = this._cfg();
    if (!configured) {
      return { ok: true, playerId: v.id, localOnly: true };
    }
    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/claim_workshop_identity`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_player_id: v.id,
        p_device_token: String(deviceToken || ''),
      }),
    });
    if (!res || res.ok !== true) {
      throw new Error((res && res.error) || '工匠ID 认领失败，请换一个 ID 重试');
    }
    return { ok: true, playerId: res.player_id || v.id };
  }

  /** 分页浏览 / 搜索 / 按 TAG 筛选云端广场卡片 */
  async list({ kind = 'all', keyword = '', tag = '', sort = 'latest', page = 1, pageSize = 24 } = {}) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) {
      return { configured: false, items: [], total: 0, page: 1 };
    }
    const p = Math.max(1, Number(page) || 1);
    const sz = Math.max(1, Math.min(60, Number(pageSize) || 24));
    const offset = (p - 1) * sz;

    const params = new URLSearchParams();
    params.set('select', 'id,kind,name,author,tags,payload,cover_url,compare_url,model_url,likes,dislikes,downloads,created_at');
    params.set('status', 'eq.published');
    if (kind && kind !== 'all') params.set('kind', 'eq.' + kind);
    const cleanTag = String(tag || '').trim().replace(/[{}",\\]/g, '').slice(0, 24);
    if (cleanTag) {
      params.set('tags', `cs.{"${cleanTag}"}`);
    }
    const kw = String(keyword || '').trim().replace(/["(),*%\\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (kw) {
      const q = `"*${kw}*"`;
      params.set('or', `(name.ilike.${q},author.ilike.${q},search_text.ilike.${q})`);
    }
    if (sort === 'downloads') params.set('order', 'downloads.desc,created_at.desc');
    else if (sort === 'likes') params.set('order', 'likes.desc,created_at.desc');
    else params.set('order', 'created_at.desc');
    // 使用 limit/offset 代替 Range 头，避免空页/越界页触发 PostgREST HTTP 416
    params.set('limit', String(sz));
    params.set('offset', String(offset));

    const rows = await fetchJson(this._fetch, `${url}/rest/v1/workshop_cards?${params.toString()}`, {
      headers: this._headers(anonKey),
    });
    const items = (Array.isArray(rows) ? rows : []).map((row) => this._mapRow(url, row)).filter(Boolean);
    return { configured: true, items, page: p, pageSize: sz, hasMore: items.length === sz };
  }

  /** 按云端 UUID 拉取单张卡片（供 printshelf://workshop/import?id= 唤起下载使用） */
  async getById(cloudId) {
    const cid = String(cloudId || '').trim();
    if (!UUID_RE.test(cid)) throw new Error('无效的云端卡片 ID');
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    const params = new URLSearchParams();
    params.set('select', 'id,kind,name,author,tags,payload,cover_url,compare_url,model_url,likes,dislikes,downloads,created_at');
    params.set('id', 'eq.' + cid);
    params.set('status', 'eq.published');
    params.set('limit', '1');
    const rows = await fetchJson(this._fetch, `${url}/rest/v1/workshop_cards?${params.toString()}`, {
      headers: this._headers(anonKey),
    });
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) throw new Error('找不到该云端卡片（可能已被删除或下架）');
    return this._mapRow(url, row);
  }

  /** 上传本地卡片到云端广场（强制工匠ID + 至少 1 个 TAG + 载荷预检 + 图片压缩 + 3MF 防病毒校验） */
  async publish(card, workshopService) {
    const dedupKey = card && card.id ? String(card.id) : '';
    if (dedupKey && this._inFlightPublish.has(dedupKey)) {
      return this._inFlightPublish.get(dedupKey);
    }
    const job = this._doPublish(card, workshopService);
    if (dedupKey) {
      this._inFlightPublish.set(dedupKey, job);
      const cleanup = () => {
        if (this._inFlightPublish.get(dedupKey) === job) this._inFlightPublish.delete(dedupKey);
      };
      job.then(cleanup, cleanup);
    }
    return job;
  }

  async _doPublish(card, workshopService) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址，请联系开发者发布配置');
    if (!card || !card.name) throw new Error('卡片数据不完整');

    const profile = workshopService.getAuthorProfile();
    const idCheck = validatePlayerId(profile && profile.nickname);
    if (!idCheck.ok) {
      throw new Error('请先设置你的工匠ID（支持中文/英文/数字），再上传卡片');
    }
    const author = idCheck.id;

    const tags = Array.isArray(card.tags)
      ? Array.from(new Set(card.tags.map((t) => String(t || '').trim().slice(0, 20)).filter(Boolean))).slice(0, 6)
      : [];
    if (!tags.length) {
      throw new Error('请至少为卡片选择 1 个 TAG 标签再上传');
    }

    const payload = { ...card, author, tags };
    delete payload.id;
    delete payload.image;
    delete payload.compareImage;
    delete payload.modelFile;

    // 上传附件前先校验载荷体积，避免超限后在 Storage 留下孤儿文件
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_CLOUD_PAYLOAD_BYTES) {
      throw new Error('卡片参数数据超过 32KB 安全上限，请精简备注或改动项后再上传');
    }

    const uid = crypto.randomBytes(6).toString('hex');

    let coverUrl = '';
    if (card.image) {
      const p = workshopService.getImagePath(card.image);
      if (p && fs.existsSync(p)) {
        const rawBuf = await fsp.readFile(p);
        const prepared = await this._prepareCloudImage(rawBuf);
        coverUrl = await this._uploadAsset(
          url, anonKey, BUCKET_IMG, `img/${uid}_cover${prepared.ext}`, prepared.buf, prepared.mime
        );
      }
    }

    let compareUrl = '';
    if (card.compareImage) {
      const p = workshopService.getImagePath(card.compareImage);
      if (p && fs.existsSync(p)) {
        const rawBuf = await fsp.readFile(p);
        const prepared = await this._prepareCloudImage(rawBuf);
        compareUrl = await this._uploadAsset(
          url, anonKey, BUCKET_IMG, `img/${uid}_cmp${prepared.ext}`, prepared.buf, prepared.mime
        );
      }
    }

    let modelUrl = '';
    if (card.kind === 'benchmark' && card.modelFile) {
      const p = workshopService.getModelFilePath(card);
      if (p && fs.existsSync(p)) {
        const buf = await fsp.readFile(p);
        if (buf.length > MAX_CLOUD_MODEL_BYTES) throw new Error('测试件 3MF 超过 15MB 云端上传上限');
        const sec = inspect3mfSecurity(buf);
        if (!sec.ok) throw new Error(sec.error);
        modelUrl = await this._uploadAsset(
          url, anonKey, BUCKET_3MF, `models/${uid}.3mf`, buf,
          'application/vnd.ms-package.3dmanufacturing-3dmodel+xml'
        );
      }
    }

    const searchText = [
      card.name, author, card.brand, card.filamentType, card.channelName,
      card.printerModel, card.basePreset, card.testType, card.note, card.guide,
      ...tags,
      ...((card.diffParams || []).map((p) => p.label + ' ' + p.displayValue)),
    ].filter(Boolean).join(' ').slice(0, 1200);

    const callPublishRpc = (existingCardId) => fetchJson(this._fetch, `${url}/rest/v1/rpc/publish_workshop_card`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_client_tag: CLOUD_DEFAULTS.CLIENT_TAG,
        p_player_id: author,
        p_device_token: profile.deviceToken,
        p_kind: card.kind,
        p_name: card.name,
        p_tags: tags,
        p_payload: payload,
        p_search_text: searchText,
        p_cover_url: coverUrl || null,
        p_compare_url: compareUrl || null,
        p_model_url: modelUrl || null,
        p_card_id: existingCardId,
      }),
    });

    const targetCardId = card.cloudId && UUID_RE.test(String(card.cloudId)) ? String(card.cloudId) : null;
    let res;
    try {
      res = await callPublishRpc(targetCardId);
    } catch (e) {
      // 若原云端卡片已在「我的上传」或管理端被删，自动退回新建发布，复用已上传附件
      if (targetCardId && /未找到本人名下的云端卡片/.test(String((e && e.message) || ''))) {
        res = await callPublishRpc(null);
      } else {
        throw e;
      }
    }

    const cloudId = res && res.cloud_id ? String(res.cloud_id) : (targetCardId || null);
    if (cloudId && card.id) {
      await workshopService.update(card.id, { cloudId, author, tags });
    }
    return { ok: true, cloudId, updated: !!(res && res.updated) };
  }

  /** 下载云端卡片到本地打印工坊（强制校验工匠ID + 同源校验 + 流式上限下载 + 3MF 安全体检） */
  async download(cloudCardOrId, workshopService) {
    const rawCid = typeof cloudCardOrId === 'string'
      ? String(cloudCardOrId).trim()
      : String((cloudCardOrId && (cloudCardOrId.cloudId || cloudCardOrId.id)) || '').trim();
    if (rawCid && this._inFlightDownload.has(rawCid)) {
      return this._inFlightDownload.get(rawCid);
    }
    const job = this._doDownload(cloudCardOrId, workshopService);
    if (rawCid) {
      this._inFlightDownload.set(rawCid, job);
      const cleanup = () => {
        if (this._inFlightDownload.get(rawCid) === job) this._inFlightDownload.delete(rawCid);
      };
      job.then(cleanup, cleanup);
    }
    return job;
  }

  async _doDownload(cloudCardOrId, workshopService) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');

    const profile = workshopService.getAuthorProfile();
    const idCheck = validatePlayerId(profile && profile.nickname);
    if (!idCheck.ok) {
      throw new Error('请先设置你的工匠ID（支持中文/英文/数字），再下载云端卡片');
    }

    let cloudCard = cloudCardOrId;
    if (typeof cloudCardOrId === 'string') {
      cloudCard = await this.getById(cloudCardOrId);
    } else if (cloudCard && !cloudCard.kind && (cloudCard.cloudId || cloudCard.id)) {
      cloudCard = await this.getById(cloudCard.cloudId || cloudCard.id);
    }
    if (!cloudCard || !cloudCard.kind) throw new Error('无效的云端卡片');

    const cid = String(cloudCard.cloudId || cloudCard.id || '');
    const existing = cid && typeof workshopService.findByCloudId === 'function'
      ? workshopService.findByCloudId(cid) : null;
    if (existing) {
      return { ...existing, alreadyDownloaded: true };
    }

    const localInput = {
      ...cloudCard,
      id: undefined,
      source: 'cloud',
      cloudId: cid,
      image: null,
      compareImage: null,
      modelFile: null,
    };

    const trustedCoverUrl = cloudCard.coverUrl ? this._publicAssetUrl(url, BUCKET_IMG, cloudCard.coverUrl) : '';
    if (trustedCoverUrl) {
      try {
        const buf = await fetchBuffer(this._fetch, trustedCoverUrl, {
          timeoutMs: 30000,
          maxBytes: MAX_CLOUD_IMAGE_BYTES * 2,
        });
        if (sniffSafeImageMime(buf)) {
          localInput.image = await workshopService.saveImageBuffer(buf);
        }
      } catch (_) { /* 封面拉取失败仍可落库 */ }
    }
    const trustedCompareUrl = cloudCard.compareUrl ? this._publicAssetUrl(url, BUCKET_IMG, cloudCard.compareUrl) : '';
    if (trustedCompareUrl) {
      try {
        const buf = await fetchBuffer(this._fetch, trustedCompareUrl, {
          timeoutMs: 30000,
          maxBytes: MAX_CLOUD_IMAGE_BYTES * 2,
        });
        if (sniffSafeImageMime(buf)) {
          localInput.compareImage = await workshopService.saveImageBuffer(buf);
        }
      } catch (_) { /* 忽略 */ }
    }
    if (cloudCard.kind === 'benchmark' && cloudCard.modelUrl) {
      const trustedModelUrl = this._publicAssetUrl(url, BUCKET_3MF, cloudCard.modelUrl);
      if (!trustedModelUrl) throw new Error('测试件下载地址不在允许的官方存储桶内，已拦截');
      const buf = await fetchBuffer(this._fetch, trustedModelUrl, {
        timeoutMs: 60000,
        maxBytes: MAX_CLOUD_MODEL_BYTES,
      });
      const sec = inspect3mfSecurity(buf);
      if (!sec.ok) throw new Error(sec.error);
      const tmp = path.join(workshopService._filesDir(), 'dl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.3mf');
      await fsp.writeFile(tmp, buf);
      try {
        const imported = await workshopService.importBenchmarkModel(tmp);
        localInput.modelFile = imported.modelFile;
        localInput.fileSize = imported.fileSize;
        if (!localInput.image && imported.image) localInput.image = imported.image;
      } finally {
        try { await fsp.unlink(tmp); } catch (_) { /* ignore */ }
      }
    }

    const saved = await workshopService.create(localInput);
    if (localInput.cloudId && UUID_RE.test(localInput.cloudId)) {
      fetchJson(this._fetch, `${url}/rest/v1/rpc/increment_workshop_counter`, {
        method: 'POST',
        headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ card_id: localInput.cloudId, field_name: 'downloads' }),
      }).catch(() => {});
    }
    return saved;
  }

  /** 点赞 / 点踩 / 取消投票（vote: 1 | -1 | 0） */
  async vote(cloudId, vote, voterToken) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    const cid = String(cloudId || '').trim();
    if (!UUID_RE.test(cid)) throw new Error('无效的云端卡片 ID');
    const v = Number(vote);
    if (![-1, 0, 1].includes(v)) throw new Error('无效的投票类型');
    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/vote_workshop_card`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_card_id: cid,
        p_voter_token: String(voterToken || ''),
        p_vote: v,
      }),
    });
    return {
      ok: true,
      likes: Number(res && res.likes) || 0,
      dislikes: Number(res && res.dislikes) || 0,
      myVote: Number(res && res.my_vote) || 0,
    };
  }

  async like(cloudId, voterToken) {
    if (!voterToken) throw new Error('缺少投票凭证，请使用最新版 PrintShelf');
    return this.vote(cloudId, 1, voterToken);
  }

  async report(cloudId, reason, deviceToken) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    const cid = String(cloudId || '').trim();
    if (!UUID_RE.test(cid)) throw new Error('无效的云端卡片 ID');
    await fetchJson(this._fetch, `${url}/rest/v1/workshop_reports`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        card_id: cid,
        reason: String(reason || '').trim().slice(0, 300),
        reporter_token: String(deviceToken || ''),
      }),
    });
    return { ok: true };
  }

  /** 查询当前设备上传到云端的全部卡片（「我的上传」模块） */
  async listMine(deviceToken) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) return { configured: false, items: [] };
    const tok = String(deviceToken || '').trim();
    if (tok.length < 16) return { configured: true, items: [] };
    let rows;
    try {
      rows = await fetchJson(this._fetch, `${url}/rest/v1/rpc/list_my_workshop_cards`, {
        method: 'POST',
        headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ p_device_token: tok }),
      });
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/Could not find the function|PGRST202|404/i.test(msg)) {
        return { configured: true, items: [], needsSqlUpgrade: true };
      }
      throw e;
    }
    const items = (Array.isArray(rows) ? rows : [])
      .map((row) => {
        const mapped = this._mapRow(url, row);
        if (mapped) {
          mapped.isMine = true;
          mapped.cloudStatus = row.status || 'published';
        }
        return mapped;
      })
      .filter(Boolean);
    return { configured: true, items, needsSqlUpgrade: false };
  }

  /** 普通玩家删除自己上传到云端的卡片（按 device_token 严格鉴权，无法删他人卡片） */
  async deleteOwn(cloudId, deviceToken) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    const cid = String(cloudId || '').trim();
    if (!UUID_RE.test(cid)) throw new Error('无效的云端卡片 ID');
    const tok = String(deviceToken || '').trim();
    if (tok.length < 16) throw new Error('设备凭证无效，无法删除云端卡片');
    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/delete_own_workshop_card`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_card_id: cid, p_device_token: tok }),
    });
    if (!res || res.ok !== true) {
      throw new Error((res && res.error) || '只能删除你自己上传的卡片');
    }
    return { ok: true, deleted: true, cloudId: cid };
  }

  /** 开发者管理员口令校验（口令绝不落盘） */
  async adminVerify(secret) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    const ok = await fetchJson(this._fetch, `${url}/rest/v1/rpc/admin_verify`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_secret: String(secret || '') }),
    });
    return { ok: ok === true };
  }

  /** 开发者管理员删卡 / 下架 / 恢复 */
  async adminManage(cloudId, action, secret) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端打印工坊尚未配置上线地址');
    const cid = String(cloudId || '').trim();
    if (!UUID_RE.test(cid)) throw new Error('无效的云端卡片 ID');
    if (!['delete', 'hide', 'publish'].includes(action)) throw new Error('不支持的管理操作');
    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/admin_manage_card`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_card_id: cid,
        p_action: action,
        p_secret: String(secret || ''),
      }),
    });
    return { ok: !!(res && res.ok), affected: Number(res && res.affected) || 0, action };
  }
}

module.exports = { WorkshopCloudClient };
