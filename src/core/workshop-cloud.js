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

const DEFAULT_TIMEOUT_MS = 12000;
const MAX_CLOUD_IMAGE_BYTES = 950 * 1024;          // 950 KB 客户端硬上限（服务端桶限 1 MB）
const MAX_CLOUD_MODEL_BYTES = 15 * 1024 * 1024;    // 15 MB 服务端桶硬上限
const BUCKET_IMG = 'workshop-img';
const BUCKET_3MF = 'workshop-3mf';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanBaseUrl(url) {
  const s = String(url || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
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
    if (e && e.name === 'AbortError') throw new Error('连接云端创意工坊超时，请检查网络');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBuffer(fetchFn, url, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error('下载云端附件失败（HTTP ' + res.status + '）');
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  } catch (e) {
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
    if (/^https?:\/\//i.test(storagePath)) return storagePath;
    const clean = String(storagePath).replace(/^\/+/, '');
    // 兼容已带桶前缀的路径（如 workshop-img/xxx.jpg）
    if (clean.startsWith(BUCKET_IMG + '/') || clean.startsWith(BUCKET_3MF + '/')) {
      return `${baseUrl}/storage/v1/object/public/${clean}`;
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
    const payload = (row.payload && typeof row.payload === 'object') ? row.payload : {};
    const tags = Array.isArray(row.tags) && row.tags.length
      ? row.tags
      : (Array.isArray(payload.tags) ? payload.tags : []);
    return {
      ...payload,
      id: String(row.id),
      cloudId: String(row.id),
      kind: row.kind,
      name: row.name,
      author: row.author || '社区玩家',
      tags,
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
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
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
      throw new Error((res && res.error) || '工坊 ID 认领失败，请换一个 ID 重试');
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
    const from = (p - 1) * sz;
    const to = from + sz - 1;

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

    const rows = await fetchJson(this._fetch, `${url}/rest/v1/workshop_cards?${params.toString()}`, {
      headers: this._headers(anonKey, { Range: `${from}-${to}` }),
    });
    const items = (Array.isArray(rows) ? rows : []).map((row) => this._mapRow(url, row)).filter(Boolean);
    return { configured: true, items, page: p, pageSize: sz, hasMore: items.length === sz };
  }

  /** 按云端 UUID 拉取单张卡片（供 printshelf://workshop/import?id= 唤起下载使用） */
  async getById(cloudId) {
    const cid = String(cloudId || '').trim();
    if (!UUID_RE.test(cid)) throw new Error('无效的云端卡片 ID');
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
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

  /** 上传本地卡片到云端广场（强制工坊 ID + 至少 1 个 TAG + 图片压缩 + 3MF 防病毒校验） */
  async publish(card, workshopService) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址，请联系开发者发布配置');
    if (!card || !card.name) throw new Error('卡片数据不完整');

    const profile = workshopService.getAuthorProfile();
    const idCheck = validatePlayerId(profile && profile.nickname);
    if (!idCheck.ok) {
      throw new Error('请先设置你的工坊 ID（支持中文/英文/数字），再上传卡片');
    }
    const author = idCheck.id;

    const tags = Array.isArray(card.tags)
      ? Array.from(new Set(card.tags.map((t) => String(t || '').trim().slice(0, 20)).filter(Boolean))).slice(0, 6)
      : [];
    if (!tags.length) {
      throw new Error('请至少为卡片选择 1 个 TAG 标签再上传');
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

    const payload = { ...card, author, tags };
    delete payload.id;
    delete payload.image;
    delete payload.compareImage;
    delete payload.modelFile;

    const searchText = [
      card.name, author, card.brand, card.filamentType, card.channelName,
      card.printerModel, card.basePreset, card.testType, card.note, card.guide,
      ...tags,
      ...((card.diffParams || []).map((p) => p.label + ' ' + p.displayValue)),
    ].filter(Boolean).join(' ').slice(0, 1200);

    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/publish_workshop_card`, {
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
        p_card_id: card.cloudId && UUID_RE.test(String(card.cloudId)) ? String(card.cloudId) : null,
      }),
    });

    const cloudId = res && res.cloud_id ? String(res.cloud_id) : (card.cloudId ? String(card.cloudId) : null);
    if (cloudId && card.id) {
      await workshopService.update(card.id, { cloudId, author, tags });
    }
    return { ok: true, cloudId, updated: !!(res && res.updated) };
  }

  /** 下载云端卡片到本地创意工坊（强制校验玩家已设置工坊 ID + 下载附件安全体检） */
  async download(cloudCardOrId, workshopService) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');

    const profile = workshopService.getAuthorProfile();
    const idCheck = validatePlayerId(profile && profile.nickname);
    if (!idCheck.ok) {
      throw new Error('请先设置你的工坊 ID（支持中文/英文/数字），再下载云端卡片');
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

    if (cloudCard.coverUrl) {
      try {
        const buf = await fetchBuffer(this._fetch, cloudCard.coverUrl);
        if (buf.length <= MAX_CLOUD_IMAGE_BYTES * 2 && sniffSafeImageMime(buf)) {
          localInput.image = await workshopService.saveImageBuffer(buf);
        }
      } catch (_) { /* 封面拉取失败仍可落库 */ }
    }
    if (cloudCard.compareUrl) {
      try {
        const buf = await fetchBuffer(this._fetch, cloudCard.compareUrl);
        if (buf.length <= MAX_CLOUD_IMAGE_BYTES * 2 && sniffSafeImageMime(buf)) {
          localInput.compareImage = await workshopService.saveImageBuffer(buf);
        }
      } catch (_) { /* 忽略 */ }
    }
    if (cloudCard.kind === 'benchmark' && cloudCard.modelUrl) {
      const buf = await fetchBuffer(this._fetch, cloudCard.modelUrl, 60000);
      if (buf.length > MAX_CLOUD_MODEL_BYTES) throw new Error('云端测试件超过 15MB 安全上限');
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
    if (localInput.cloudId) {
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
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
    const v = Number(vote);
    if (![-1, 0, 1].includes(v)) throw new Error('无效的投票类型');
    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/vote_workshop_card`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_card_id: String(cloudId),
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
    if (voterToken) return this.vote(cloudId, 1, voterToken);
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
    await fetchJson(this._fetch, `${url}/rest/v1/rpc/increment_workshop_counter`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ card_id: String(cloudId), field_name: 'likes' }),
    });
    return { ok: true };
  }

  async report(cloudId, reason, deviceToken) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
    await fetchJson(this._fetch, `${url}/rest/v1/workshop_reports`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        card_id: String(cloudId),
        reason: String(reason || '').trim().slice(0, 300),
        reporter_token: String(deviceToken || ''),
      }),
    });
    return { ok: true };
  }

  /** 开发者管理员口令校验（口令绝不落盘） */
  async adminVerify(secret) {
    const { url, anonKey, configured } = this._cfg();
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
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
    if (!configured) throw new Error('云端创意工坊尚未配置上线地址');
    if (!['delete', 'hide', 'publish'].includes(action)) throw new Error('不支持的管理操作');
    const res = await fetchJson(this._fetch, `${url}/rest/v1/rpc/admin_manage_card`, {
      method: 'POST',
      headers: this._headers(anonKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_card_id: String(cloudId),
        p_action: action,
        p_secret: String(secret || ''),
      }),
    });
    return { ok: !!(res && res.ok), affected: Number(res && res.affected) || 0, action };
  }
}

module.exports = { WorkshopCloudClient };
