'use strict';
/**
 * 创意工坊本地核心服务（纯 Node，禁止 require('electron')）。
 *
 * 数据目录（全部独立，绝不污染 library.json）：
 *   data/workshop.json          卡片索引
 *   data/workshop-img/<sha1>.<ext>   封面图与对比图（shelf://workshop-img/<file>）
 *   data/workshop-files/<sha1>.3mf   标准测试件 3MF 文件
 *
 * 支持三类卡片：
 *   1. filament  耗材卡（图片/名称/价格/建议温度/流量比例/种类/购买渠道，支持一键导入耗材管理）
 *   2. preset    参数卡（效果图/名称/仅修改过的差异参数/玩家可自定义白名单卡片样式，支持 3MF 提取 & 导出切片 JSON）
 *   3. benchmark 标准测试件卡（3MF 测试模型，如小船/拉丝/温度塔，自动取图或 3D 渲染，一键切片打开）
 * 并支持 .pscard.zip 单文件分享包导入导出（无网/群聊分享也无缝可用）。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const paths = require('./paths');
const U = require('./utils');
const { safeWebUrl } = require('./safe-url');
const model3mf = require('./model3mf');
const { extractFrom3mf, exportSlicerPresetJson, applyPresetTo3mf, applyFilamentTo3mf, makeParamEntry, formatParamValue } = require('./preset-extract');
const { PRESET_TAGS, validatePlayerId, inspect3mfSecurity, sniffSafeImageMime } = require('./workshop-cloud-defaults');
const { sanitizeFilamentProfile, listUserFilamentPresets } = require('./slicer-presets');

const HEX = /^#[0-9a-fA-F]{6}$/;
const KINDS = new Set(['filament', 'preset', 'benchmark']);
const LAYOUTS = new Set(['classic', 'poster', 'spec', 'compare']);
const BADGE_POS = new Set(['tl', 'tr']);
const COVER_FITS = new Set(['cover', 'contain']);
const TEST_TYPES = [
  { id: 'benchy', label: '小船综合测试' },
  { id: 'stringing', label: '拉丝 / 回抽测试' },
  { id: 'temp', label: '温度塔测试' },
  { id: 'overhang', label: '悬垂 / 桥接测试' },
  { id: 'tolerance', label: '公差 / 间隙测试' },
  { id: 'first_layer', label: '首层调平测试' },
  { id: 'flow', label: '流量 / 压力提前' },
  { id: 'support', label: '支撑拆解测试' },
  { id: 'other', label: '其他测试件' },
];
const FILAMENT_TYPES = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PC', 'PA', 'Silk', '哑光', '碳纤', '支撑', '其他'];

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_MODEL_BYTES = 50 * 1024 * 1024;

function emptyData() {
  return {
    schemaVersion: 1,
    updatedAt: Date.now(),
    authorProfile: { nickname: '', deviceToken: '' },
    items: {},
  };
}

function safeColor(v, fallback = '#4F46E5') {
  const s = String(v == null ? '' : v).trim();
  return HEX.test(s) ? s.toUpperCase() : String(fallback).toUpperCase();
}

function safeStr(v, maxLen = 200) {
  return String(v == null ? '' : v).trim().slice(0, maxLen);
}

function safeNum(v, min = 0, max = 999999) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
}

function normalizeCardStyle(raw) {
  const s = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const layout = LAYOUTS.has(s.layout) ? s.layout : 'classic';
  const accent = safeColor(s.accent, '#4f46e5');
  const badge = safeStr(s.badge, 18);
  const badgePos = BADGE_POS.has(s.badgePos) ? s.badgePos : 'tl';
  const pinnedKeys = Array.isArray(s.pinnedKeys)
    ? Array.from(new Set(s.pinnedKeys.map((k) => safeStr(k, 80)).filter(Boolean))).slice(0, 4)
    : [];
  const coverFit = COVER_FITS.has(s.coverFit) ? s.coverFit : 'cover';
  const scaleRaw = Number(s.coverScale);
  const coverScale = Number.isFinite(scaleRaw) ? Math.max(0.5, Math.min(3, Math.round(scaleRaw * 100) / 100)) : 1;
  const xRaw = Number(s.coverX);
  const coverX = Number.isFinite(xRaw) ? Math.max(-100, Math.min(100, Math.round(xRaw * 10) / 10)) : 0;
  const yRaw = Number(s.coverY);
  const coverY = Number.isFinite(yRaw) ? Math.max(-100, Math.min(100, Math.round(yRaw * 10) / 10)) : 0;
  return { layout, accent, badge, badgePos, pinnedKeys, coverFit, coverScale, coverX, coverY };
}

function normalizeDiffParams(list, { isBase020 = true } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = safeStr(item.key, 80);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const val = safeStr(item.value, 120);
    if (!val) continue;
    const base = makeParamEntry(key, val, { isBase020 });
    out.push({
      ...base,
      label: safeStr(item.label, 60) || base.label,
      // 始终按最新 value 重新格式化展示文案（避免手动输入 gyroid/1/150 保存成未翻译原始值）
      displayValue: formatParamValue(key, val),
      defaultValue: base.defaultValue,
    });
    if (out.length >= 120) break;
  }
  return out;
}

function normalizeCard(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const kind = KINDS.has(r.kind) ? r.kind : 'preset';
  const now = Date.now();
  const createdAt = Number.isFinite(Number(r.createdAt)) && Number(r.createdAt) > 0 ? Number(r.createdAt) : now;
  const updatedAt = Number.isFinite(Number(r.updatedAt)) && Number(r.updatedAt) > 0 ? Number(r.updatedAt) : createdAt;
  const tags = Array.isArray(r.tags)
    ? Array.from(new Set(r.tags.map((t) => safeStr(t, 24)).filter(Boolean))).slice(0, 8)
    : [];

  const base = {
    id: safeStr(r.id, 64),
    kind,
    name: safeStr(r.name, 80),
    author: safeStr(r.author, 40),
    source: r.source === 'cloud' ? 'cloud' : 'local',
    cloudId: r.cloudId ? safeStr(r.cloudId, 80) : null,
    image: typeof r.image === 'string' && r.image ? path.basename(r.image) : null,
    compareImage: typeof r.compareImage === 'string' && r.compareImage ? path.basename(r.compareImage) : null,
    tags,
    note: safeStr(r.note, 2000),
    cardStyle: normalizeCardStyle(r.cardStyle),
    likes: Math.max(0, Number(r.likes) || 0),
    downloads: Math.max(0, Number(r.downloads) || 0),
    printerModel: safeStr(r.printerModel, 60),
    createdAt,
    updatedAt,
  };

  if (kind === 'filament') {
    const rawUrl = safeStr(r.channelUrl, 400);
    return {
      ...base,
      brand: safeStr(r.brand, 60) || '其他 / 自定义',
      filamentType: safeStr(r.filamentType, 24) || 'PLA',
      color: safeColor(r.color, '#64748b'),
      pricePerKg: safeNum(r.pricePerKg, 0, 99999),
      nozzleTemp: safeStr(r.nozzleTemp, 32),
      bedTemp: safeStr(r.bedTemp, 32),
      flowRatio: safeStr(r.flowRatio, 24),
      maxVolumetricSpeed: safeStr(r.maxVolumetricSpeed, 24),
      retraction: safeStr(r.retraction, 40),
      dryingTip: safeStr(r.dryingTip, 60),
      channelName: safeStr(r.channelName, 60),
      channelUrl: rawUrl ? (safeWebUrl(rawUrl) || '') : '',
      slicerPresetName: safeStr(r.slicerPresetName, 100),
      slicerPresetInherits: safeStr(r.slicerPresetInherits, 120),
      slicerFilamentId: safeStr(r.slicerFilamentId, 24),
      rawFilamentProfile: sanitizeFilamentProfile(r.rawFilamentProfile),
    };
  }

  if (kind === 'preset') {
    const rawDiffMap = {};
    if (r.rawDiffMap && typeof r.rawDiffMap === 'object' && !Array.isArray(r.rawDiffMap)) {
      let count = 0;
      for (const [k, v] of Object.entries(r.rawDiffMap)) {
        const kk = safeStr(k, 80);
        if (!kk || kk === '__proto__' || kk === 'constructor' || kk === 'prototype') continue;
        if (v !== undefined && v !== null) {
          rawDiffMap[kk] = safeStr(v, 160);
          if (++count >= 160) break;
        }
      }
    }
    const basePreset = safeStr(r.basePreset, 60) || '0.20mm Standard';
    const diffParams = normalizeDiffParams(r.diffParams, { isBase020: /^0\.20?mm/i.test(basePreset) });
    return {
      ...base,
      basePreset,
      printerModel: safeStr(r.printerModel, 60),
      nozzleDiameter: safeStr(r.nozzleDiameter, 16) || '0.4',
      filamentType: safeStr(r.filamentType, 24) || 'PLA',
      diffParams,
      rawDiffMap,
    };
  }

  // benchmark
  return {
    ...base,
    testType: TEST_TYPES.some((t) => t.id === r.testType) ? r.testType : 'other',
    modelFile: typeof r.modelFile === 'string' && r.modelFile ? path.basename(r.modelFile) : null,
    modelFileName: safeStr(r.modelFileName, 120),
    fileSize: Math.max(0, Number(r.fileSize) || 0),
    plateCount: Math.max(0, Number(r.plateCount) || 0),
    weightG: r.weightG != null && Number.isFinite(Number(r.weightG)) && Number(r.weightG) > 0
      ? Math.round(Number(r.weightG) * 10) / 10 : null,
    printTimeMin: r.printTimeMin != null && Number.isFinite(Number(r.printTimeMin)) && Number(r.printTimeMin) > 0
      ? Math.round(Number(r.printTimeMin)) : null,
    guide: safeStr(r.guide, 2000),
  };
}

class WorkshopService {
  constructor({ dataDir, filaments = null } = {}) {
    this._dataDir = dataDir ? path.resolve(dataDir) : null;
    this.filaments = filaments || null;
    this._data = emptyData();
    this._writeQueue = Promise.resolve();
  }

  _filePath() {
    return this._dataDir ? path.join(this._dataDir, 'workshop.json') : paths.getWorkshopPath();
  }

  _imagesDir() {
    return this._dataDir ? path.join(this._dataDir, 'workshop-img') : paths.getWorkshopImagesDir();
  }

  _filesDir() {
    return this._dataDir ? path.join(this._dataDir, 'workshop-files') : paths.getWorkshopFilesDir();
  }

  async init() {
    await fsp.mkdir(path.dirname(this._filePath()), { recursive: true });
    await fsp.mkdir(this._imagesDir(), { recursive: true });
    await fsp.mkdir(this._filesDir(), { recursive: true });
    const file = this._filePath();
    let needInitialSave = false;
    try {
      const rawTxt = await fsp.readFile(file, 'utf8');
      const txt = rawTxt.charCodeAt(0) === 0xfeff ? rawTxt.slice(1) : rawTxt;
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') {
        const items = {};
        for (const [id, rec] of Object.entries(parsed.items)) {
          if (!rec || typeof rec !== 'object') continue;
          const norm = normalizeCard({ ...rec, id: rec.id || id });
          if (norm.id) items[norm.id] = norm;
        }
        const tok = safeStr(parsed.authorProfile && parsed.authorProfile.deviceToken, 80);
        this._data = {
          schemaVersion: 1,
          updatedAt: Number(parsed.updatedAt) || Date.now(),
          authorProfile: {
            nickname: safeStr(parsed.authorProfile && parsed.authorProfile.nickname, 40),
            deviceToken: tok || this._genToken(),
          },
          items,
        };
        if (!tok) needInitialSave = true;
      } else {
        throw new Error('workshop.json 结构无效');
      }
    } catch (err) {
      this._data = emptyData();
      let recoveredToken = '';
      let recoveredNick = '';
      if (!err || err.code !== 'ENOENT') {
        // 文件存在但损坏：先备份再尝试保底抢救 deviceToken 与工匠ID，防止用户永久丢失云端名下卡片归属
        try {
          if (fs.existsSync(file)) {
            const raw = await fsp.readFile(file, 'utf8').catch(() => '');
            const tm = /"deviceToken"\s*:\s*"(ps_[0-9a-f]{16,64})"/i.exec(raw);
            if (tm) recoveredToken = tm[1];
            const nm = /"nickname"\s*:\s*"([^"\\]{2,20})"/.exec(raw);
            if (nm && validatePlayerId(nm[1]).ok) recoveredNick = nm[1];
            const bak = file + '.corrupt-' + Date.now();
            await fsp.copyFile(file, bak).catch(() => {});
          }
        } catch (_) { /* ignore */ }
      }
      this._data.authorProfile.deviceToken = recoveredToken || this._genToken();
      if (recoveredNick) this._data.authorProfile.nickname = recoveredNick;
      needInitialSave = true;
    }
    if (needInitialSave) {
      await this._save();
    }
  }

  _genToken() {
    return 'ps_' + crypto.randomBytes(16).toString('hex');
  }

  _save() {
    this._data.updatedAt = Date.now();
    const payload = JSON.stringify(this._data, null, 2);
    const file = this._filePath();
    const job = this._writeQueue.then(async () => {
      const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
      await fsp.writeFile(tmp, payload, 'utf8');
      try {
        await fsp.rename(tmp, file);
      } catch (e) {
        if (e && (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES')) {
          const bak = file + '.bak-' + process.pid + '-' + Math.random().toString(36).slice(2, 6);
          let movedOld = false;
          try {
            if (fs.existsSync(file)) {
              await fsp.rename(file, bak);
              movedOld = true;
            }
            await fsp.rename(tmp, file);
            if (movedOld) { try { await fsp.unlink(bak); } catch (_) { /* ignore */ } }
          } catch (e2) {
            if (movedOld && !fs.existsSync(file) && fs.existsSync(bak)) {
              try { await fsp.rename(bak, file); } catch (_) { /* ignore */ }
            }
            try { await fsp.unlink(tmp); } catch (_) { /* ignore */ }
            throw e2;
          }
        } else {
          try { await fsp.unlink(tmp); } catch (_) { /* ignore */ }
          throw e;
        }
      }
    });
    // 单次写盘失败不毒化后续队列
    this._writeQueue = job.catch(() => {});
    return job;
  }

  flush() {
    return this._writeQueue;
  }

  getAuthorProfile() {
    const p = this._data.authorProfile || { nickname: '', deviceToken: '' };
    return {
      nickname: safeStr(p.nickname, 40),
      deviceToken: safeStr(p.deviceToken, 80),
    };
  }

  async setAuthorNickname(nickname) {
    const raw = String(nickname == null ? '' : nickname).trim();
    const prev = safeStr(this._data.authorProfile && this._data.authorProfile.nickname, 40);
    if (!raw) {
      if (prev) throw new Error('工匠ID 已绑定，不能清空');
      return this.getAuthorProfile();
    }
    const v = validatePlayerId(raw);
    if (!v.ok) throw new Error(v.error);
    if (prev && v.id === prev) {
      return this.getAuthorProfile();
    }
    this._data.authorProfile.nickname = v.id;
    try {
      await this._save();
    } catch (e) {
      this._data.authorProfile.nickname = prev;
      throw e;
    }
    return this.getAuthorProfile();
  }

  /** 存一张图片缓冲区（按内容 sha1 命名，校验真实图片魔数与 5MB 上限，支持 PNG / JPG / WebP） */
  async saveImageBuffer(buf) {
    if (!buf || !buf.length) throw new Error('图片内容为空');
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (b.length > MAX_IMAGE_BYTES) throw new Error('图片超过 5 MB 上限，请压缩后再上传');
    const info = sniffSafeImageMime(b);
    if (!info) throw new Error('仅支持 PNG / JPG / WebP 图片');
    const name = crypto.createHash('sha1').update(b).digest('hex').slice(0, 24) + info.ext;
    const dst = path.join(this._imagesDir(), name);
    await fsp.mkdir(this._imagesDir(), { recursive: true });
    if (!fs.existsSync(dst)) await fsp.writeFile(dst, b);
    return name;
  }

  async saveImageFromFile(srcPath) {
    if (!srcPath || !fs.existsSync(srcPath)) throw new Error('找不到图片文件');
    const st = await fsp.stat(srcPath);
    if (st.size > MAX_IMAGE_BYTES) throw new Error('图片超过 5 MB 上限，请压缩后再上传');
    const buf = await fsp.readFile(srcPath);
    return this.saveImageBuffer(buf);
  }

  async saveImageFromDataUrl(dataUrl) {
    const m = /^data:image\/(?:png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!m) throw new Error('图片格式无效，仅支持 PNG / JPG / WebP');
    const buf = Buffer.from(m[1], 'base64');
    return this.saveImageBuffer(buf);
  }

  getImagePath(fileName) {
    if (!fileName) return null;
    return path.join(this._imagesDir(), path.basename(String(fileName)));
  }

  getModelFilePath(cardOrFile) {
    const f = typeof cardOrFile === 'string' ? cardOrFile : (cardOrFile && cardOrFile.modelFile);
    if (!f) return null;
    return path.join(this._filesDir(), path.basename(String(f)));
  }

  /** 导入测试件 3MF 到本地工坊附件库，并自动提取缩略图（含无图 3D 渲染兜底）与基础元数据 */
  async importBenchmarkModel(srcPath) {
    if (!srcPath || !fs.existsSync(srcPath)) throw new Error('找不到 3MF 文件');
    const st = await fsp.stat(srcPath);
    if (!st.isFile() || st.size === 0) throw new Error('所选文件为空');
    if (st.size > MAX_MODEL_BYTES) throw new Error('测试件 3MF 超过 50 MB 上限');
    const sec = inspect3mfSecurity(srcPath);
    if (!sec.ok) throw new Error(sec.error);
    const parsed = await model3mf.parse3mf(srcPath, { withThumbnail: true, withMeta: true });
    if (!parsed.ok) throw new Error(parsed.error || '3MF 文件解析失败');

    const buf = await fsp.readFile(srcPath);
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 24);
    const modelFile = hash + '.3mf';
    await fsp.mkdir(this._filesDir(), { recursive: true });
    const dst = path.join(this._filesDir(), modelFile);
    if (!fs.existsSync(dst)) await fsp.writeFile(dst, buf);

    let image = null;
    if (parsed.thumbnail && parsed.thumbnail.data && parsed.thumbnail.data.length) {
      try { image = await this.saveImageBuffer(parsed.thumbnail.data); } catch (_) { image = null; }
    }

    const baseName = path.basename(srcPath, path.extname(srcPath));
    return {
      modelFile,
      modelFileName: path.basename(srcPath),
      suggestedName: baseName,
      fileSize: st.size,
      plateCount: (parsed.meta && parsed.meta.plateCount) || 1,
      weightG: (parsed.meta && parsed.meta.weightG) || null,
      image,
    };
  }

  /** 从 3MF 一键提取工艺差异参数（+ 耗材槽位 + 自动保存默认封面图） */
  async inspect3mfForCard(srcPath, opts = {}) {
    const extracted = extractFrom3mf(srcPath);
    let image = null;
    const preferred = opts && Buffer.isBuffer(opts.preferredCoverBuffer) && opts.preferredCoverBuffer.length
      ? opts.preferredCoverBuffer
      : null;
    if (preferred) {
      try { image = await this.saveImageBuffer(preferred); } catch (_) { image = null; }
    }
    if (!image && extracted.cover && extracted.cover.data) {
      try { image = await this.saveImageBuffer(extracted.cover.data); } catch (_) { image = null; }
    }
    return {
      diffSource: extracted.diffSource,
      processPreset: extracted.processPreset,
      filaments: extracted.filaments,
      image,
      sourceFileName: path.basename(srcPath),
    };
  }

  list({ kind = 'all', keyword = '', testType = '', filamentType = '', sort = 'updated' } = {}) {
    const kw = String(keyword || '').trim().toLowerCase();
    let arr = Object.values(this._data.items).map((x) => ({ ...x }));
    if (kind && kind !== 'all' && KINDS.has(kind)) {
      arr = arr.filter((x) => x.kind === kind);
    }
    if (testType) arr = arr.filter((x) => x.kind === 'benchmark' && x.testType === testType);
    if (filamentType) arr = arr.filter((x) => x.filamentType === filamentType);
    if (kw) {
      arr = arr.filter((x) => {
        const hay = [
          x.name, x.author, x.brand, x.filamentType, x.channelName, x.printerModel,
          x.basePreset, x.note, x.guide, x.cardStyle && x.cardStyle.badge,
          ...(x.tags || []),
          ...((x.diffParams || []).map((p) => p.label + ' ' + p.displayValue + ' ' + p.key)),
        ].join(' ').toLowerCase();
        return hay.includes(kw);
      });
    }
    if (sort === 'name') arr.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    else if (sort === 'price') arr.sort((a, b) => (a.pricePerKg || 99999) - (b.pricePerKg || 99999));
    else arr.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return arr;
  }

  stats() {
    const all = Object.values(this._data.items);
    let filament = 0, preset = 0, benchmark = 0;
    for (const c of all) {
      if (c.kind === 'filament') filament++;
      else if (c.kind === 'preset') preset++;
      else if (c.kind === 'benchmark') benchmark++;
    }
    return { total: all.length, filament, preset, benchmark };
  }

  get(id) {
    const rec = this._data.items[String(id || '')];
    return rec ? { ...rec } : null;
  }

  findByCloudId(cloudId) {
    const cid = String(cloudId || '').trim();
    if (!cid) return null;
    const hit = Object.values(this._data.items).find((x) => x && x.cloudId === cid);
    return hit ? { ...hit } : null;
  }

  allCloudIds() {
    const out = [];
    for (const c of Object.values(this._data.items)) {
      if (c && c.cloudId) out.push(String(c.cloudId));
    }
    return out;
  }

  /** 安全回收已失去引用的图片与测试件 3MF（只清理显式传入的旧附件，不误删正在编辑草稿的新图） */
  async _cleanupUnreferenced(images = [], models = []) {
    const usedImgs = new Set();
    const usedModels = new Set();
    for (const c of Object.values(this._data.items)) {
      if (!c) continue;
      if (c.image) usedImgs.add(path.basename(c.image));
      if (c.compareImage) usedImgs.add(path.basename(c.compareImage));
      if (c.modelFile) usedModels.add(path.basename(c.modelFile));
    }
    for (const f of images) {
      const name = f ? path.basename(String(f)) : '';
      if (!name || usedImgs.has(name)) continue;
      try { await fsp.unlink(path.join(this._imagesDir(), name)); } catch (_) { /* ignore */ }
    }
    for (const f of models) {
      const name = f ? path.basename(String(f)) : '';
      if (!name || usedModels.has(name)) continue;
      try { await fsp.unlink(path.join(this._filesDir(), name)); } catch (_) { /* ignore */ }
    }
  }

  async create(input) {
    if (!input || typeof input !== 'object') throw new Error('卡片数据无效');
    const name = safeStr(input.name, 80);
    if (!name) throw new Error('请填写卡片名称');
    const id = 'ws_' + U.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
    const now = Date.now();
    const author = safeStr(input.author, 40) || this._data.authorProfile.nickname || '本地工匠';
    const card = normalizeCard({ ...input, id, name, author, createdAt: now, updatedAt: now });
    this._data.items[id] = card;
    try {
      await this._save();
    } catch (e) {
      delete this._data.items[id];
      throw e;
    }
    return { ...card };
  }

  async update(id, patch) {
    const cur = this._data.items[String(id || '')];
    if (!cur) throw new Error('找不到要编辑的卡片');
    const prevImgs = [cur.image, cur.compareImage].filter(Boolean);
    const prevModels = cur.modelFile ? [cur.modelFile] : [];
    const next = normalizeCard({
      ...cur,
      ...(patch || {}),
      id: cur.id,
      kind: cur.kind,
      createdAt: cur.createdAt,
      updatedAt: Date.now(),
    });
    if (!next.name) throw new Error('卡片名称不能为空');
    this._data.items[cur.id] = next;
    try {
      await this._save();
    } catch (e) {
      this._data.items[cur.id] = cur;
      throw e;
    }
    await this._cleanupUnreferenced(prevImgs, prevModels);
    return { ...next };
  }

  async remove(id) {
    const key = String(id || '');
    const cur = this._data.items[key];
    if (!cur) return { ok: false };
    const oldImgs = [cur.image, cur.compareImage].filter(Boolean);
    const oldModels = cur.modelFile ? [cur.modelFile] : [];
    delete this._data.items[key];
    try {
      await this._save();
    } catch (e) {
      this._data.items[key] = cur;
      throw e;
    }
    await this._cleanupUnreferenced(oldImgs, oldModels);
    return { ok: true, id: key };
  }

  /** 将耗材卡一键导入到 PrintShelf 现有「耗材管理」 */
  async importToFilaments(cardId) {
    if (!this.filaments) throw new Error('耗材管理服务未就绪');
    const card = this.get(cardId);
    if (!card || card.kind !== 'filament') throw new Error('仅耗材卡可导入耗材管理');

    const paramsParts = [];
    if (card.filamentType && ['Silk', '哑光', '碳纤'].includes(card.filamentType)) {
      paramsParts.push('质地 ' + card.filamentType);
    }
    if (card.nozzleTemp) paramsParts.push('喷嘴 ' + card.nozzleTemp + '℃');
    if (card.bedTemp) paramsParts.push('热床 ' + card.bedTemp + '℃');
    if (card.flowRatio) paramsParts.push('流量 ' + card.flowRatio);
    if (card.maxVolumetricSpeed) paramsParts.push('最大体积速度 ' + card.maxVolumetricSpeed + ' mm³/s');
    if (card.retraction) paramsParts.push('回抽 ' + card.retraction);

    const noteParts = [];
    if (card.channelName) noteParts.push('购买渠道：' + card.channelName + (card.channelUrl ? ' (' + card.channelUrl + ')' : ''));
    if (card.dryingTip) noteParts.push('烘干建议：' + card.dryingTip);
    if (card.note) noteParts.push(card.note);

    // 映射工坊特色质地名到耗材管理标准材质枚举，避免落成「其他」
    const mapFilamentType = (ft, name) => {
      const valid = new Set(['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PC', 'PA', 'PVA', '支撑', '其他']);
      if (valid.has(ft)) return ft;
      const upperName = String(name || '').toUpperCase();
      if (ft === 'Silk' || ft === '哑光') {
        if (upperName.includes('PETG')) return 'PETG';
        return 'PLA';
      }
      if (ft === '碳纤') {
        if (upperName.includes('PA')) return 'PA';
        if (upperName.includes('PETG')) return 'PETG';
        if (upperName.includes('ABS')) return 'ABS';
        if (upperName.includes('ASA')) return 'ASA';
        if (upperName.includes('PLA')) return 'PLA';
        return '其他';
      }
      return '其他';
    };

    const created = await this.filaments.create({
      name: card.name,
      brand: card.brand,
      type: mapFilamentType(card.filamentType, card.name),
      color: card.color,
      pricePerKg: card.pricePerKg || 0,
      params: paramsParts.join(' · '),
      note: noteParts.join('\n'),
      kind: 'catalog',
    });

    // 复制封面图进耗材管理图库
    if (card.image) {
      const imgPath = this.getImagePath(card.image);
      if (imgPath && fs.existsSync(imgPath) && typeof this.filaments.setImage === 'function') {
        try { await this.filaments.setImage(created.id, imgPath); } catch (_) { /* 封面复制失败不影响导入 */ }
      }
    }
    return created;
  }

  /** 导出参数卡为切片软件可导入的标准 JSON */
  exportPresetJson(cardId) {
    const card = this.get(cardId);
    if (!card || card.kind !== 'preset') throw new Error('仅参数卡支持导出切片预设 JSON');
    return {
      fileName: U.safeFileName(card.name || 'preset') + '.json',
      content: exportSlicerPresetJson(card),
    };
  }

  /** 将参数卡的改动项写入指定 3MF（同目录生成不覆盖原文件的新副本） */
  async applyPresetTo3mf(cardId, src3mfPath, { outPath } = {}) {
    const card = this.get(cardId);
    if (!card || card.kind !== 'preset') throw new Error('仅参数卡支持导入到 3MF');
    if (!src3mfPath || !fs.existsSync(src3mfPath)) throw new Error('找不到目标 3MF 文件');
    if (path.extname(src3mfPath).toLowerCase() !== '.3mf') throw new Error('目标文件不是 .3mf 格式');
    const st = await fsp.stat(src3mfPath);
    if (!st.isFile() || st.size === 0) throw new Error('目标 3MF 文件为空');
    if (st.size > 400 * 1024 * 1024) throw new Error('目标 3MF 超过 400 MB 安全上限，暂不支持直接写入');

    let target = outPath ? path.resolve(outPath) : '';
    if (target) {
      if (path.extname(target).toLowerCase() !== '.3mf') throw new Error('输出路径必须为 .3mf 文件');
      if (path.resolve(target).toLowerCase() === path.resolve(src3mfPath).toLowerCase()) {
        throw new Error('输出路径不能覆盖源 3MF 文件');
      }
    } else {
      const dir = path.dirname(src3mfPath);
      const ext = path.extname(src3mfPath) || '.3mf';
      const stem = path.basename(src3mfPath, ext);
      const tag = U.safeFileName(card.name || '参数').slice(0, 32) || '参数';
      target = path.join(dir, `${stem}_${tag}${ext}`);
      let n = 2;
      while (fs.existsSync(target) && n < 200) {
        target = path.join(dir, `${stem}_${tag} (${n})${ext}`);
        n++;
      }
    }
    return applyPresetTo3mf(card, src3mfPath, target);
  }

  /** 列出本机切片软件（Bambu Studio / OrcaSlicer / Creality Print）中用户创建的耗材预设 */
  listSlicerFilamentPresets(opts = {}) {
    return listUserFilamentPresets(opts);
  }

  /** 将耗材卡的耗材丝预设写入指定 3MF（同目录生成不覆盖原文件的新副本） */
  async applyFilamentTo3mf(cardId, src3mfPath, { outPath, slotScope = 'first', slicerRoots } = {}) {
    const card = this.get(cardId);
    if (!card || card.kind !== 'filament') throw new Error('仅耗材卡支持替换 3MF 耗材预设');
    if (!src3mfPath || !fs.existsSync(src3mfPath)) throw new Error('找不到目标 3MF 文件');
    if (path.extname(src3mfPath).toLowerCase() !== '.3mf') throw new Error('目标文件不是 .3mf 格式');
    const st = await fsp.stat(src3mfPath);
    if (!st.isFile() || st.size === 0) throw new Error('目标 3MF 文件为空');
    if (st.size > 400 * 1024 * 1024) throw new Error('目标 3MF 超过 400 MB 安全上限，暂不支持直接写入');

    let target = outPath ? path.resolve(outPath) : '';
    if (target) {
      if (path.extname(target).toLowerCase() !== '.3mf') throw new Error('输出路径必须为 .3mf 文件');
      if (path.resolve(target).toLowerCase() === path.resolve(src3mfPath).toLowerCase()) {
        throw new Error('输出路径不能覆盖源 3MF 文件');
      }
    } else {
      const dir = path.dirname(src3mfPath);
      const ext = path.extname(src3mfPath) || '.3mf';
      const stem = path.basename(src3mfPath, ext);
      const tag = U.safeFileName(card.name || '耗材').slice(0, 32) || '耗材';
      target = path.join(dir, `${stem}_${tag}${ext}`);
      let n = 2;
      while (fs.existsSync(target) && n < 200) {
        target = path.join(dir, `${stem}_${tag} (${n})${ext}`);
        n++;
      }
    }
    return applyFilamentTo3mf(card, src3mfPath, target, { slotScope, slicerRoots });
  }

  /** 打包导出单文件 .pscard.zip（支持跨设备/群聊离线分享） */
  async exportCardPackage(cardId, outPath) {
    const card = this.get(cardId);
    if (!card) throw new Error('找不到要导出的卡片');
    const zip = new AdmZip();
    const manifest = {
      format: 'printshelf-workshop-card',
      version: 1,
      exportedAt: Date.now(),
      card: { ...card, source: 'local' },
    };
    if (card.image) {
      const p = this.getImagePath(card.image);
      if (p && fs.existsSync(p)) {
        const ext = path.extname(card.image) || '.png';
        manifest.coverEntry = 'cover' + ext;
        zip.addFile(manifest.coverEntry, await fsp.readFile(p));
      }
    }
    if (card.compareImage) {
      const p = this.getImagePath(card.compareImage);
      if (p && fs.existsSync(p)) {
        const ext = path.extname(card.compareImage) || '.png';
        manifest.compareEntry = 'compare' + ext;
        zip.addFile(manifest.compareEntry, await fsp.readFile(p));
      }
    }
    if (card.kind === 'benchmark' && card.modelFile) {
      const p = this.getModelFilePath(card);
      if (p && fs.existsSync(p)) {
        manifest.modelEntry = 'model.3mf';
        zip.addFile('model.3mf', await fsp.readFile(p));
      }
    }
    zip.addFile('card.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    zip.writeZip(outPath);
    return { ok: true, outPath };
  }

  /** 从 .pscard.zip 分享包导入卡片到本地工坊（带 zip-slip 与 zip-bomb 预检） */
  async importCardPackage(pkgPath) {
    if (!pkgPath || !fs.existsSync(pkgPath)) throw new Error('找不到卡片分享包');
    const st = await fsp.stat(pkgPath);
    if (st.size > 60 * 1024 * 1024) throw new Error('分享包体积超限（>60MB）');
    const zip = new AdmZip(pkgPath);

    const readSafeEntry = (entryName, maxBytes, label) => {
      const clean = String(entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!clean || clean.includes('..') || clean.includes('/')) {
        throw new Error('卡片包包含非法条目路径：' + label);
      }
      const e = zip.getEntry(clean);
      if (!e || e.isDirectory) return null;
      const declSize = Number(e.header && e.header.size) || 0;
      if (declSize > maxBytes) {
        throw new Error(label + ' 解压体积超出安全上限，已拒绝导入');
      }
      const buf = e.getData();
      if (buf.length > maxBytes) {
        throw new Error(label + ' 体积超出安全上限，已拒绝导入');
      }
      return buf;
    };

    const metaBuf = readSafeEntry('card.json', 2 * 1024 * 1024, 'card.json');
    if (!metaBuf) throw new Error('无效的 PrintShelf 卡片包（缺少 card.json）');
    const manifest = JSON.parse(metaBuf.toString('utf8'));
    if (!manifest || manifest.format !== 'printshelf-workshop-card' || !manifest.card) {
      throw new Error('不支持的卡片包格式');
    }
    const rawCard = { ...manifest.card, image: null, compareImage: null, modelFile: null, cloudId: null, source: 'local' };
    if (manifest.coverEntry) {
      const b = readSafeEntry(manifest.coverEntry, MAX_IMAGE_BYTES, '封面图');
      if (b) rawCard.image = await this.saveImageBuffer(b);
    }
    if (manifest.compareEntry) {
      const b = readSafeEntry(manifest.compareEntry, MAX_IMAGE_BYTES, '对比图');
      if (b) rawCard.compareImage = await this.saveImageBuffer(b);
    }
    if (rawCard.kind === 'benchmark' && manifest.modelEntry) {
      const mbuf = readSafeEntry(manifest.modelEntry, MAX_MODEL_BYTES, '测试件 3MF');
      if (mbuf) {
        const tmp3mf = path.join(this._filesDir(), 'import-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.3mf');
        await fsp.writeFile(tmp3mf, mbuf);
        try {
          const imported = await this.importBenchmarkModel(tmp3mf);
          rawCard.modelFile = imported.modelFile;
          rawCard.fileSize = imported.fileSize;
          if (!rawCard.image && imported.image) rawCard.image = imported.image;
        } finally {
          try { await fsp.unlink(tmp3mf); } catch (_) { /* ignore */ }
        }
      }
    }
    return this.create(rawCard);
  }
}

module.exports = {
  WorkshopService,
  TEST_TYPES,
  FILAMENT_TYPES,
  PRESET_TAGS,
  validatePlayerId,
  normalizeCardStyle,
  normalizeCard,
};
