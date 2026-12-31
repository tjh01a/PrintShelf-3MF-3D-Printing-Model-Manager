'use strict';
/**
 * 打印机管理（契约 P-3）：把「快造 U1」和「拓竹」合并成一套统一模型。
 * 纯 Node，禁止 require('electron')。
 *
 * 为什么能合并：两台机器的局域网协议都是开放的，而且都已经实测跑通
 *   · 快造 U1   Klipper + Moonraker，http://<ip>:7125，免认证，读 objects/query
 *   · 拓竹      局域网 MQTT/TLS 8883，用户 bblp + 屏幕访问码，订阅 device/<sn>/report
 * 我们不去模拟切片软件，只做「同一张卡片上看见两台机器在干什么」。
 *
 * 统一后的状态（normalize 的输出）：
 *   { id, kind, name, model, ip, online, state, stateText,
 *     job:{name,percent,layer,layers,remainingMin,elapsedMin},
 *     temps:{nozzle:{cur,target},bed:{cur,target},chamber:{...}|null},
 *     materials:[{slot,type,color,active}], fan, speed, updatedAt }
 */
const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');

const BambuMqtt = require('./bambu-mqtt');
const Moonraker = require('./moonraker');
const catalog = require('./device-catalog');
const { createAdapter } = require('./adapters');
const { discoverPrinters } = require('./discovery');

const POLL_MS_DEFAULT = 3000;
const BAMBU_BACKOFF_MS = 3000;      // 断线重连起点，失败逐次翻倍，最多 30 秒
const BAMBU_HEAL_MS = 300000;       // 连不上时自动找「同序列号的新 IP」的节流：5 分钟内不重复扫
const BAMBU_HEAL_MAX = 6;           // 每个打印机每次运行最多扫 6 轮，避免云端模式时一直刷局域网
const BAMBU_LAN_RETRY_MS = 300000;  // 双通道：走云端时每 5 分钟偷偷试一次局域网，恢复了就切回来
// 配置不完整（缺 serial / accessCode）时不能每 3 秒刷一次离线提示与界面更新。
const CONFIG_BACKOFF_MS = 5000;     // 起点 5 秒，逐次翻倍，最多 2 分钟
const CONFIG_BACKOFF_MAX = 120000;
const PRINTER_MODES = ['lan', 'cloud', 'auto'];
/**
 * 拓竹 MQTT 的 spd_lvl 是档位枚举（1 静音 / 2 标准 / 3 运动 / 4 狂暴），
 * 不是百分比。前端拿到 3 直接当百分比渲染就会显示「3%」，所以要在归一化时
 * 额外给一个真正的百分比字段 speedPct；speed 保留原枚举值以兼容既有契约与单测。
 */
const BAMBU_SPEED_PCT = { 1: 50, 2: 100, 3: 124, 4: 166 };
/** 拓竹风扇是 0–15 档标度；少数固件给 0–100 百分比，两种都要能识别 */
const BAMBU_FAN_SCALE = 15;

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = mergeDeep(out[k] && typeof out[k] === 'object' ? out[k] : {}, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const round1 = (v) => Math.round(num(v) * 10) / 10;

/**
 * 颜色归一化 → "#RRGGBB"。
 * 固件给两种写法：8 位十六进制 "39FF14FF" 是 RRGGBBAA（取前 6 位）；
 * 十进制整数（含纯数字字符串）是 AARRGGBB 的 uint32（取低 24 位）。
 * 老代码先看长度再看数字，8 位十进制被当成 hex 截断，非法 hex 也会被误收（P1-12）。
 */
function argbToHex(v) {
  if (v == null || v === '') return '#9AA3AF';
  const raw = String(v).trim().replace(/^#/, '');
  if (!raw) return '#9AA3AF';
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return '#9AA3AF';
    return '#' + ((n >>> 0) & 0xffffff).toString(16).padStart(6, '0').toUpperCase();
  }
  if (/^[0-9a-fA-F]{8}$/.test(raw)) return '#' + raw.slice(0, 6).toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return '#' + raw.toUpperCase();
  return '#9AA3AF';
}

class PrinterService extends EventEmitter {
  constructor({ store, cloud } = {}) {
    super();
    if (!store) throw new Error('PrinterService 初始化失败：缺少 store');
    this.store = store;
    this.cloud = cloud || null;   // BambuCloud 实例：云端通道的 token 来源
    this._bambu = new Map();   // id -> { client, state, connectedAt, lastError }
    this._adapters = new Map(); // id -> PrinterAdapter（非拓竹/快造）
    this._adapterFail = new Map();
    this._cache = new Map();   // id -> normalized status
    this._timer = null;
    this._ticking = false;
    this._moonFail = new Map();
    this._healAt = new Map();  // id -> 上次自动找 IP 的时间戳
    this.intervalMs = POLL_MS_DEFAULT;
  }

  // ------------------------------------------------------------------ 配置

  list() {
    const s = (this.store.getSettings && this.store.getSettings()) || {};
    return Array.isArray(s.printers) ? s.printers.map((p) => ({ ...p })) : [];
  }

  get(id) {
    return this.list().find((p) => p.id === id) || null;
  }

  async _write(list) {
    await this.store.updateSettings({ printers: list });
  }

  async add({ kind, name, ip, serial = '', accessCode = '', model = '', cameraUrl = '', mode = 'auto', port = 0, adapter = '', brandLabel = '' } = {}) {
    const k = catalog.normalizeKind(kind);
    if (!catalog.BRANDS[k]) throw new Error('未知的打印机类型：' + kind);
    const netMode = PRINTER_MODES.includes(mode) ? mode : 'auto';
    const host = String(ip || '').trim();
    if (!host) throw new Error('请填写打印机 IP');
    const list = this.list();
    if (list.some((p) => p.ip === host)) throw new Error('这台打印机已经添加过了：' + host);
    const brand = catalog.BRANDS[k];
    const item = {
      id: 'pr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      kind: k,
      adapter: String(adapter || brand.adapter || '').trim(),
      name: String(name || brand.label).trim(),
      // 用户自定义的品牌显示名（留空则用目录里的默认品牌名）
      brandLabel: String(brandLabel || '').trim(),
      ip: host,
      port: Number(port) || brand.defaultPort || 0,
      serial: String(serial || '').trim(),
      accessCode: String(accessCode || '').trim(),
      // 可选的摄像头地址（快照或 MJPEG）。留空则用机型自带的取帧方式。
      cameraUrl: String(cameraUrl || '').trim(),
      model: String(model || '').trim(),
      // 拓竹连接通道：lan / cloud / auto（默认自动：局域网优先，失败切云端）
      mode: netMode,
      enabled: true,
    };
    list.push(item);
    await this._write(list);
    this.emit('changed', { type: 'add', id: item.id });
    return item;
  }

  async update(id, patch = {}) {
    const list = this.list();
    const cur = list.find((p) => p.id === id);
    if (!cur) throw new Error('找不到这台打印机');
    const before = { ...cur };
    let kindChanged = false;
    if ('kind' in patch && patch.kind != null) {
      const k = catalog.normalizeKind(patch.kind);
      if (!catalog.BRANDS[k]) throw new Error('未知的打印机类型：' + patch.kind);
      if (k !== cur.kind) {
        cur.kind = k;
        kindChanged = true;
        if (!('adapter' in patch) || !patch.adapter) {
          cur.adapter = catalog.BRANDS[k].adapter || '';
        }
      }
    }
    for (const k of ['name', 'brandLabel', 'ip', 'serial', 'accessCode', 'model', 'cameraUrl', 'adapter']) {
      if (k in patch && patch[k] != null) cur[k] = String(patch[k]).trim();
    }
    if ('port' in patch && patch.port != null) cur.port = Number(patch.port) || 0;
    if ('enabled' in patch) cur.enabled = !!patch.enabled;
    if ('mode' in patch) {
      const m = String(patch.mode || '').trim();
      if (!PRINTER_MODES.includes(m)) throw new Error('非法的连接模式：' + patch.mode);
      cur.mode = m;
    }
    await this._write(list);
    // 只有连接参数真的变了才断开重连：改个名字 / 换个品牌显示名不应该把正在打印的
    // MQTT 或 Moonraker 连接掐掉，否则用户改完名字会看到设备闪一下「连接中」。
    const connKeys = ['kind', 'ip', 'port', 'serial', 'accessCode', 'adapter', 'mode', 'enabled'];
    const connChanged = kindChanged || connKeys.some((k) => k in patch && patch[k] !== undefined &&
      String(patch[k]).trim() !== String(before[k] ?? '').trim());
    if (connChanged) {
      this._dropConnection(id);
      if (kindChanged) {
        const cached = this._cache.get(id);
        if (cached) {
          const brand = catalog.brandOf(cur.kind);
          const beta = catalog.isBeta(cur.kind);
          cached.kind = cur.kind;
          cached.brand = cur.kind;
          cached.brandLabel = this._brandLabelOf(cur);
          cached.adapter = cur.adapter || (brand ? brand.adapter : cur.kind);
          cached.beta = beta;
          cached.betaNote = beta ? catalog.BETA_NOTE : '';
          cached.capabilities = catalog.capabilitiesOf(cur.kind);
          this._cache.set(id, cached);
          this.emit('update', cached);
        }
      }
    } else {
      // 连接没动，但缓存里的名字/品牌名要立刻跟着改，左侧卡片和右侧标题才不会各说各的
      const cached = this._cache.get(id);
      if (cached) {
        if ('name' in patch) cached.name = cur.name;
        if ('brandLabel' in patch) cached.brandLabel = this._brandLabelOf(cur);
        this._cache.set(id, cached);
        this.emit('update', cached);
      }
    }
    this.emit('changed', { type: 'update', id });
    return cur;
  }

  /** 自定义品牌名优先，留空回落到目录里的默认品牌名 */
  _brandLabelOf(p) {
    const brand = catalog.BRANDS[p.kind];
    const custom = String((p && p.brandLabel) || '').trim();
    if (custom) return custom;
    return brand ? brand.label : '未知设备';
  }

  /**
   * 按给定 id 顺序重排设备（拖拽排序落盘）。
   * ids 里没有的设备（并发新增、旧数据）原顺序追加到末尾，绝不丢设备。
   */
  async reorder(ids = []) {
    if (!Array.isArray(ids)) throw new Error('排序数据格式不对：需要设备 ID 数组');
    const list = this.list();
    const byId = new Map(list.map((p) => [p.id, p]));
    const ordered = [];
    for (const raw of ids) {
      const id = String(raw == null ? '' : raw).trim();
      if (!id || !byId.has(id)) continue;
      if (ordered.some((p) => p.id === id)) continue;
      ordered.push(byId.get(id));
    }
    for (const p of list) if (!ordered.some((o) => o.id === p.id)) ordered.push(p);
    if (ordered.length !== list.length) throw new Error('排序失败：设备数量不一致');
    await this._write(ordered);
    this.emit('changed', { type: 'reorder' });
    return { ok: true, ids: ordered.map((p) => p.id) };
  }

  async remove(id) {
    const list = this.list().filter((p) => p.id !== id);
    await this._write(list);
    this._dropConnection(id);
    this._cache.delete(id);
    this.emit('changed', { type: 'remove', id });
    return true;
  }

  // ------------------------------------------------------------------ 状态

  /** 缓存的统一状态（给渲染层随时取） */
  snapshot() {
    return this.list().filter((p) => p.enabled !== false).map((p) => {
      const c = this._cache.get(p.id);
      return c || this._offline(p);
    });
  }

  _offline(p, via = 'lan') {
    const brand = catalog.brandOf(p.kind);
    const beta = catalog.isBeta(p.kind);
    return {
      id: p.id, kind: p.kind, name: p.name, model: p.model || '', ip: p.ip,
      brand: p.kind, brandLabel: this._brandLabelOf(p),
      adapter: p.adapter || (brand ? brand.adapter : p.kind),
      beta, betaNote: beta ? catalog.BETA_NOTE : '',
      capabilities: catalog.capabilitiesOf(p.kind),
      via,
      online: false, state: 'offline', stateText: '离线',
      job: null,
      temps: { nozzle: { cur: 0, target: 0 }, bed: { cur: 0, target: 0 }, chamber: null },
      materials: [], fan: null, speed: null, speedPct: null, camera: null,
      updatedAt: 0, error: '',
    };
  }

  /** 全部断开重连（拓竹账号登录/退出后调用） */
  reload() {
    for (const ent of this._bambu.values()) {
      try { ent.client && ent.client.close(); } catch (_) { /* 忽略 */ }
    }
    this._bambu.clear();
    for (const a of this._adapters.values()) {
      try { a.disconnect && a.disconnect(); } catch (_) { /* 忽略 */ }
    }
    this._adapters.clear();
    this._cache.clear();
    this.tick().catch(() => {});
  }

  start(intervalMs) {
    if (intervalMs) this.intervalMs = clamp(Number(intervalMs) || POLL_MS_DEFAULT, 1000, 30000);
    if (this._timer) return;
    const tick = () => { this.tick().catch(() => {}); };
    this._timer = setInterval(tick, this.intervalMs);
    if (this._timer.unref) this._timer.unref();
    tick();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    for (const id of Array.from(this._bambu.keys())) this._dropConnection(id);
    for (const id of Array.from(this._adapters.keys())) this._dropConnection(id);
  }

  /** 跑一轮：快造/拓竹保留已验证通道；其余品牌走统一适配器 */
  async tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      const list = this.list().filter((p) => p.enabled !== false);
      await Promise.all(list.map((p) => {
        if (p.kind === 'bambu') return this._ensureBambu(p);
        if (p.kind === 'snapmaker') return this._pollMoonraker(p);
        return this._pollAdapter(p);
      }));
    } finally {
      this._ticking = false;
    }
  }

  // ------------------------------------------------------------------ 快造

  async _pollMoonraker(p) {
    const mk = new Moonraker({ host: p.ip, port: p.port || 7125 });
    try {
      const st = await mk.status();
      const fails = (this._moonFail.get(p.id) || 0);
      void fails;
      this._moonFail.delete(p.id);
      this._cache.set(p.id, this._normalizeSnapmaker(p, st));
      this.emit('update', this._cache.get(p.id));
    } catch (e) {
      const n = (this._moonFail.get(p.id) || 0) + 1;
      this._moonFail.set(p.id, n);
      // 偶发超时不立刻判离线，连续两次才算
      if (n >= 2) {
        const off = this._offline(p);
        off.error = e.message;
        this._cache.set(p.id, off);
        this.emit('update', off);
      }
    }
  }

  _ensureAdapter(p) {
    let a = this._adapters.get(p.id);
    if (a) return a;
    a = createAdapter({
      id: p.id, kind: p.kind, adapter: p.adapter, ip: p.ip, port: p.port,
      name: p.name, model: p.model, serial: p.serial, accessCode: p.accessCode,
      apiKey: p.accessCode, cameraUrl: p.cameraUrl,
    });
    this._adapters.set(p.id, a);
    return a;
  }

  /** 非拓竹/快造品牌：一个设备一个适配器，适配器自己维护连接。 */
  async _pollAdapter(p) {
    let a;
    try { a = this._ensureAdapter(p); } catch (e) {
      const off = this._offline(p);
      off.error = e.message;
      this._cache.set(p.id, off);
      this.emit('update', off);
      return;
    }
    try {
      const st = await a.getStatus();
      this._adapterFail.delete(p.id);
      // 历史误识别为通用 Klipper 的快造 U1：一旦读到 lava 或四头对象指纹，自动无感升级回快造
      if (p.kind === 'moonraker' && (a.isSnapmakerU1 || catalog.inferBrand(a.modelName || st.model || '') === 'snapmaker')) {
        const upgraded = await this._maybeUpgradeToSnapmaker(p, {
          hostname: a.modelName || st.model || '',
          isSnapmakerU1: !!a.isSnapmakerU1,
        });
        if (upgraded && upgraded.kind === 'snapmaker') {
          await this._pollMoonraker(upgraded);
          return;
        }
      }
      st.name = p.name || st.name;
      st.brandLabel = this._brandLabelOf(p);
      st.ip = p.ip;
      this._cache.set(p.id, st);
      this.emit('update', st);
    } catch (e) {
      const n = (this._adapterFail.get(p.id) || 0) + 1;
      this._adapterFail.set(p.id, n);
      if (n >= 2) {
        const off = this._offline(p);
        off.error = (e && e.message) || '连接失败';
        this._cache.set(p.id, off);
        this.emit('update', off);
      }
    }
  }

  /** 自动将误识别为 moonraker 的快造 U1 升级为 snapmaker（绝不反向降级）。 */
  async _maybeUpgradeToSnapmaker(p, hint = {}) {
    if (!p || p.kind !== 'moonraker') return p;
    const isU1 = !!hint.isSnapmakerU1 || catalog.inferBrand(hint.hostname || hint.model || '') === 'snapmaker';
    if (!isU1) return p;
    const patch = { kind: 'snapmaker', adapter: 'moonraker' };
    const curName = String(p.name || '').trim();
    if (!curName || /^(klipper\s*打印机|lava|moonraker)$/i.test(curName)) {
      patch.name = 'Snapmaker U1';
    }
    const curModel = String(p.model || '').trim();
    if (!curModel || /^lava$/i.test(curModel)) {
      patch.model = 'Snapmaker U1';
    }
    try {
      return await this.update(p.id, patch);
    } catch (_) {
      return p;
    }
  }

  _normalizeSnapmaker(p, st) {
    const ps = st.print_stats || {};
    const vs = st.virtual_sdcard || {};
    const info = ps.info || {};
    const bed = st.heater_bed || {};
    const ex = st.extruder || {};
    const cfgT = st.print_task_config || {};

    const stateMap = {
      standby: 'idle', printing: 'printing', paused: 'paused',
      complete: 'finished', cancelled: 'idle', error: 'error',
    };
    const state = stateMap[ps.state] || 'idle';

    // 进度：优先字节进度；有些 gcode 不带 M73 时它很粗，再用层数交叉校验取较大值
    let prog = clamp(num(vs.progress), 0, 1);
    if (info.total_layer > 0) {
      const byLayer = clamp(num(info.current_layer) / num(info.total_layer), 0, 1);
      prog = Math.max(prog, byLayer);
    }
    if (state === 'idle') prog = 0;
    if (state === 'finished') prog = 1;
    const percent = Math.round(prog * 100);
    const elapsedMin = Math.round(num(ps.print_duration) / 60);

    // 剩余时间：Klipper 不直接给 ETA，顺序是
    //   ① 文件名里带时长（快造导出的名字形如 xxx_PETG_12h19m）→ 用总时长 × (1-进度)
    //   ② 进度够大时用已打印时间反推
    //   ③ 都不行就留 0，界面显示「—」，不编造数字
    let totalMin = this._durationFromName(ps.filename);
    if (!totalMin) {
      const td = num(ps.total_duration);
      if (td > 60) totalMin = Math.round(td / 60);
    }
    let remainingMin = 0;
    if (state === 'printing' || state === 'paused') {
      if (totalMin > 0 && prog > 0) remainingMin = Math.max(0, Math.round(totalMin * (1 - prog)));
      else if (prog >= 0.02) remainingMin = Math.round(elapsedMin * (1 - prog) / prog);
      if (remainingMin > 60 * 72) remainingMin = 0;   // 明显不合理的估算就不显示
    }

    const types = Array.isArray(cfgT.filament_type) ? cfgT.filament_type : [];
    const colors = Array.isArray(cfgT.filament_color_rgba) ? cfgT.filament_color_rgba : [];
    const vendors = Array.isArray(cfgT.filament_vendor) ? cfgT.filament_vendor : [];
    const thExt = String((st.toolhead && st.toolhead.extruder) || '').trim();
    const thMatch = /^extruder(\d*)$/i.exec(thExt);
    let activeIdx = thMatch ? (thMatch[1] ? Number(thMatch[1]) : 0) : num(ex.extruder_index);

    // 四工具头温度：U1 暴露 extruder / extruder1..3，每路都有自己的 temperature/target。
    // 只显示当前喷嘴会让另外三个头的状态完全不可见（用户明确要求每个头都要有温度）。
    const heads = [];
    for (let i = 0; i < 4; i++) {
      const key = i === 0 ? 'extruder' : 'extruder' + i;
      const e = st[key];
      if (!e || e.temperature == null) continue;
      // 用键位序（extruder=0, extruder1=1…）当显示编号：实测个别固件里
      // extruder.extruder_index 与对象名不一致（夹具里就是 1），按字段取会导致两个头同时高亮。
      heads.push({
        index: i,
        cur: round1(e.temperature),
        target: round1(e.target),
        active: false,
      });
    }
    if (heads.length > 1) {
      let curHead = heads.find((h) => h.index === activeIdx) || heads[0];
      // 若当前记录的喷头处于常温未加热（target <= 0），而其他喷头正在加热/打印，则自动跟随正在工作的喷头
      if ((curHead.target || 0) <= 0) {
        const heating = heads.filter((h) => (h.target || 0) > 0);
        if (heating.length) {
          heating.sort((a, b) => (b.target - a.target) || (b.cur - a.cur));
          curHead = heating[0];
          activeIdx = curHead.index;
        }
      }
      for (const h of heads) h.active = (h.index === activeIdx);
    } else if (heads.length === 1) {
      heads[0].active = true;
    }

    const materials = types.map((t, i) => ({
      slot: i + 1,
      type: String(t || '—'),
      vendor: String(vendors[i] || ''),
      color: argbToHex(colors[i]),
      active: activeIdx === i,
    }));
    const activeHead = heads.length > 1 ? (heads.find((h) => h.active) || heads[0]) : null;
    const cavity = st['temperature_sensor cavity'] || null;
    const ledObj = st['led cavity_led'] || null;
    const light = (ledObj && Array.isArray(ledObj.color_data) && Array.isArray(ledObj.color_data[0]))
      ? ledObj.color_data[0].some((v) => Number(v) > 0)
      : null;

    // 实际挤出耗材长度（mm）→ 按 1.75mm 线径和材质密度估算克数
    const filamentUsedMm = ps.filament_used != null && Number.isFinite(Number(ps.filament_used))
      ? Math.max(0, round1(ps.filament_used))
      : 0;
    const activeMatType = String((materials[activeIdx] && materials[activeIdx].type) || types[0] || '').toUpperCase();
    const densityMap = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PA: 1.14, PC: 1.20, PVA: 1.23, HIPS: 1.04 };
    let matDensity = 1.24;
    for (const [k, d] of Object.entries(densityMap)) {
      if (activeMatType.includes(k)) { matDensity = d; break; }
    }
    const weightG = filamentUsedMm > 0
      ? Math.round((filamentUsedMm * Math.PI * 0.875 * 0.875 / 1000) * matDensity * 100) / 100
      : null;
    const errorDetail = String(
      ps.message || (st.webhooks && st.webhooks.state_message) || ''
    ).trim().slice(0, 500);

    return {
      id: p.id, kind: 'snapmaker', name: p.name,
      brand: 'snapmaker', brandLabel: this._brandLabelOf(p),
      adapter: 'moonraker', beta: false, betaNote: '',
      capabilities: catalog.capabilitiesOf('snapmaker'),
      model: p.model || 'Snapmaker U1', ip: p.ip,
      online: true, state, stateText: this._stateText(state),
      job: (ps.filename && this._jobVisible(state)) ? {
        name: ps.filename, percent: clamp(percent, 0, 100),
        layer: num(info.current_layer), layers: num(info.total_layer),
        elapsedMin, remainingMin,
        filamentUsedMm: filamentUsedMm > 0 ? filamentUsedMm : null,
        weightG,
      } : null,
      temps: {
        // nozzle 始终反映当前正在使用的活跃喷头；多头的完整列表在 heads
        nozzle: activeHead
          ? { cur: activeHead.cur, target: activeHead.target, index: activeHead.index }
          : { cur: round1(ex.temperature), target: round1(ex.target) },
        bed: { cur: round1(bed.temperature), target: round1(bed.target) },
        chamber: cavity ? { cur: round1(cavity.temperature), target: 0 } : null,
        heads: heads.length > 1 ? heads : null,
      },
      materials, fan: null, speed: null, speedPct: null, light,
      errorDetail,
      updatedAt: Date.now(), error: '',
    };
  }

  /** 从 gcode 文件名里读时长，例如 xxx_PETG_12h19m.gcode → 739 */
  _durationFromName(name) {
    const m = /(\d+)\s*h\s*(\d+)\s*m/i.exec(String(name || ''));
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    const m2 = /(\d+)\s*m\s*(\d+)\s*s/i.exec(String(name || ''));
    if (m2) return Number(m2[1]) + Math.round(Number(m2[2]) / 60);
    return 0;
  }

  // ------------------------------------------------------------------ 拓竹

  /**
   * 决定这台拓竹走哪条通道。
   *   mode 'auto'（默认）：局域网优先；局域网失败切云端；走云端时每 5 分钟试一次局域网，恢复就切回。
   *   mode 'lan'：只走局域网（不想让账号 token 参与的场合）。
   *   mode 'cloud'：只走云端。
   * 返回 'lan' / 'cloud'；null 表示云端必要但没登录。
   */
  _pickChannel(p, ent) {
    const mode = p.mode || 'auto';
    const cloudOk = !!(this.cloud && this.cloud.status().loggedIn && !this.cloud.status().expired);
    if (mode === 'cloud') return cloudOk ? 'cloud' : null;
    if (mode === 'lan') return 'lan';
    if (!cloudOk) return 'lan';
    if (ent.channel === 'cloud') {
      if (Date.now() - (ent.lastLanProbe || 0) > BAMBU_LAN_RETRY_MS) {
        ent.lastLanProbe = Date.now();
        this._probe(p.ip, 8883, 1500).then((ok) => {
          if (ok && ent.channel === 'cloud') {
            ent.channel = 'lan';
            ent.nextTry = 0;      // 下个 tick 自动用局域网重连
          }
        }).catch(() => {});
      }
      return 'cloud';
    }
    return 'lan';
  }

  /** 云端连接参数；不可用返回 { error } */
  _cloudConn() {
    if (!this.cloud) return { error: '云端通道未启用' };
    const st = this.cloud.status();
    if (!st.loggedIn) return { error: '拓竹账号未登录：点设备页右上角「拓竹账号」登录后自动走云端' };
    if (st.expired) return { error: '拓竹登录已过期：请重新登录拓竹账号' };
    return { host: this.cloud.mqttHost(), username: 'u_' + st.uid, password: this.cloud.token() };
  }

  async _ensureBambu(p) {
    let ent = this._bambu.get(p.id);
    if (!ent) {
      ent = { client: null, state: {}, connectedAt: 0, fails: 0, nextTry: 0, lastError: '',
        channel: 'lan', lastLanProbe: 0 };
      this._bambu.set(p.id, ent);
    }
    if (ent.client) return;                     // 已连着，靠推送即可
    if (Date.now() < ent.nextTry) return;       // 退避期内不重连，避免把打印机连接数打满
    // 配置缺项是可预期的静态状态：必须退避，否则每 3 秒发一次 update 事件刷界面。
    const missing = !p.serial ? '缺少打印机序列号'
      : (p.mode !== 'cloud' && !p.accessCode
        ? '缺少访问码：在打印机屏幕上查看，或登录拓竹账号自动获取' : null);
    if (missing) {
      ent.fails = (ent.fails || 0) + 1;
      ent.nextTry = Date.now() + Math.min(CONFIG_BACKOFF_MAX, CONFIG_BACKOFF_MS * Math.pow(2, ent.fails - 1));
      const off = this._offline(p);
      off.error = missing;
      this._cache.set(p.id, off);
      this.emit('update', off);
      return;
    }

    const mode = p.mode || 'auto';
    const chan = this._pickChannel(p, ent);
    if (!chan) {
      const off = this._offline(p, 'cloud');
      off.state = 'connecting';
      off.stateText = '连接中';
      off.error = '云端通道需要先登录拓竹账号（设备页右上角「拓竹账号」）';
      this._cache.set(p.id, off);
      this.emit('update', off);
      ent.nextTry = Date.now() + 60000;
      return;
    }

    let host = p.ip;
    let username = 'bblp';
    let password = p.accessCode;
    let via = 'lan';
    if (chan === 'cloud') {
      const cc = this._cloudConn();
      if (!cc || cc.error) {
        const off = this._offline(p, 'cloud');
        off.state = 'connecting';
        off.stateText = '连接中';
        off.error = (cc && cc.error) || '云端通道不可用';
        this._cache.set(p.id, off);
        this.emit('update', off);
        ent.nextTry = Date.now() + 60000;
        return;
      }
      host = cc.host;
      username = cc.username;
      password = cc.password;
      via = 'cloud';
    }

    const client = new BambuMqtt({ host, serial: p.serial, accessCode: p.accessCode, username, password });
    ent.client = client;
    ent.channel = via;
    client.on('connected', () => {
      ent.connectedAt = Date.now();
      ent.lastError = '';
      ent.fails = 0;
      ent.nextTry = 0;
    });
    client.on('report', ({ data }) => {
      ent.state = mergeDeep(ent.state, data);
      // MQTT 为增量合并：进入新一轮打印/准备/空闲且本帧未携带新错误码时，清掉上一任务残留的错误字段
      const dp = data && data.print;
      if (dp && typeof dp === 'object' && ent.state && ent.state.print) {
        const gState = String(ent.state.print.gcode_state || '');
        const hasNewErr = (dp.print_error && String(dp.print_error) !== '0')
          || (dp.mc_print_error_code && String(dp.mc_print_error_code) !== '0')
          || !!(dp.fail_reason || dp.print_error_msg)
          || (Array.isArray(dp.hms) && dp.hms.length > 0);
        if ((gState === 'RUNNING' || gState === 'PREPARE' || gState === 'IDLE') && !hasNewErr) {
          ent.state.print.print_error = 0;
          ent.state.print.mc_print_error_code = 0;
          ent.state.print.fail_reason = '';
          ent.state.print.print_error_msg = '';
          ent.state.print.hms = [];
        }
      }
      const norm = this._normalizeBambu(p, ent.state);
      norm.via = via;
      this._cache.set(p.id, norm);
      this.emit('update', norm);
    });
    client.on('error', (e) => {
      const text = this._bambuErrorText(e, p, via);
      ent.lastError = text;
      ent.client = null;
      ent.fails = (ent.fails || 0) + 1;
      ent.nextTry = Date.now() + Math.min(30000, BAMBU_BACKOFF_MS * Math.pow(2, ent.fails - 1));
      const off = this._offline(p, via);
      off.error = text;
      // 首次启动给两次重试的宽限显示「连接中」；再连不上就明确标「离线」，
      // 否则打印机换了 IP / 没开局域网模式时，卡片会永远停在连接中，看着像还在努力。
      if (!ent.connectedAt && ent.fails < 2) { off.state = 'connecting'; off.stateText = '连接中'; }

      // 双通道切换：局域网失败且有云端 → 3 秒后直接走云；云端失败 → 回退局域网。
      // 这样打印机换 IP / 没开局域网模式 / 云端抖动，都不需要人工干预。
      const canCloud = !!(this.cloud && this.cloud.status().loggedIn && !this.cloud.status().expired);
      if (via === 'lan' && mode !== 'lan' && this._isNetError(e) && canCloud) {
        ent.channel = 'cloud';
        ent.nextTry = Date.now() + 3000;
        off.via = 'cloud';
        off.error = '局域网连不上（' + text + '），已自动切到云端通道';
      } else if (via === 'cloud' && mode === 'auto' && p.ip && this._isNetError(e)) {
        ent.channel = 'lan';
        ent.nextTry = Date.now() + 15000;
        off.via = 'lan';
        off.error = '云端连不上（' + text + '），稍后回退局域网直连';
      }

      this._cache.set(p.id, off);
      this.emit('update', off);
      // IP 被 DHCP 换掉是最常见的原因：只在局域网通道下扫网段纠正
      if (via === 'lan' && this._isNetError(e)) this._healBambuIp(p).catch(() => {});
    });
    client.on('disconnect', () => {
      ent.client = null;
      ent.fails = (ent.fails || 0) + 1;
      ent.nextTry = Date.now() + Math.min(30000, BAMBU_BACKOFF_MS * Math.pow(2, ent.fails - 1));
      if (ent.connectedAt) {
        const off = this._offline(p);
        off.error = '与打印机断开，正在重连…';
        off.state = 'connecting';
        off.stateText = '连接中';
        this._cache.set(p.id, off);
        this.emit('update', off);
      }
    });
    client.connect();
  }

  _normalizeBambu(p, st) {
    const pr = st.print || {};
    const stateMap = {
      IDLE: 'idle', PREPARE: 'preparing', RUNNING: 'printing',
      PAUSE: 'paused', FINISH: 'finished', FAILED: 'error', SLICING: 'preparing',
    };
    const state = stateMap[pr.gcode_state] || 'idle';
    let percent = clamp(num(pr.mc_percent), 0, 100);
    if (state === 'finished') percent = 100;

    // 实测：AMS 数据在 print.ams 里面，不在顶层；两种位置都兜一下
    const amsRoot = pr.ams || st.ams || {};
    const amsArr = amsRoot.ams || [];
    const trays = amsArr[0] && Array.isArray(amsArr[0].tray) ? amsArr[0].tray : [];
    // 当前在用的槽：不同固件把它放在 ams / ams[0] / 每个 tray 上（255 表示外挂料盘）
    let trayNow = amsRoot.tray_now != null ? num(amsRoot.tray_now)
      : (amsArr[0] && amsArr[0].tray_now != null ? num(amsArr[0].tray_now) : -1);
    if (trayNow < 0) {
      const marked = trays.findIndex((t) => t && String(t.tray_now) === '1');
      if (marked >= 0) trayNow = marked;
    }
    const materials = trays
      .filter((t) => t && t.tray_type)
      .map((t) => ({
        slot: num(t.id) + 1,
        type: String(t.tray_type || '—'),
        vendor: String(t.tray_sub_brands || ''),
        color: argbToHex(t.tray_color),
        active: trayNow === num(t.id),
      }));

    const jobName = pr.subtask_name || pr.gcode_file;

    // 风扇：老固件给数组 ["100"]，真实机器常给字符串档位 "0"–"15"（0–15 标度）。
    // 只处理数组会导致真机永远显示 0%，所以要把标度换算成百分比。
    let fan = null;
    if (Array.isArray(pr.cooling_fan_speed)) {
      fan = num(pr.cooling_fan_speed[0]);
    } else if (pr.cooling_fan_speed != null && String(pr.cooling_fan_speed).trim() !== '') {
      const rawFan = Number(pr.cooling_fan_speed);
      if (Number.isFinite(rawFan)) {
        fan = rawFan <= BAMBU_FAN_SCALE
          ? Math.round((rawFan / BAMBU_FAN_SCALE) * 100)
          : clamp(Math.round(rawFan), 0, 100);
      }
    }

    // 速度：spd_mag 是真实百分比（50–200），spd_lvl 只是档位枚举。
    // speed 保留枚举值以兼容既有契约；speedPct 才是能直接画的百分比。
    const lvl = pr.spd_lvl != null ? num(pr.spd_lvl) : null;
    let speedPct = null;
    if (pr.spd_mag != null && Number(pr.spd_mag) >= 50 && Number(pr.spd_mag) <= 200) {
      speedPct = Math.round(Number(pr.spd_mag));
    } else if (lvl != null && BAMBU_SPEED_PCT[lvl]) {
      speedPct = BAMBU_SPEED_PCT[lvl];
    }

    const rawErrCode = pr.print_error || pr.mc_print_error_code || 0;
    const hmsList = Array.isArray(pr.hms)
      ? pr.hms.slice(0, 5).filter((h) => h && typeof h === 'object').map((h) => ({ attr: h.attr, code: h.code }))
      : [];
    const errorCode = (rawErrCode && String(rawErrCode) !== '0') ? String(rawErrCode) : '';
    const errorDetail = String(pr.fail_reason || pr.print_error_msg || '').trim().slice(0, 500);

    return {
      id: p.id, kind: 'bambu', name: p.name,
      brand: 'bambu', brandLabel: this._brandLabelOf(p),
      adapter: 'bambu', beta: false, betaNote: '',
      capabilities: catalog.capabilitiesOf('bambu'),
      model: p.model || pr.machine_name || 'Bambu Lab', ip: p.ip,
      online: true, state, stateText: this._stateText(state),
      job: (jobName && this._jobVisible(state)) ? {
        name: jobName, percent: Math.round(percent),
        layer: num(pr.layer_num), layers: num(pr.total_layer_num),
        elapsedMin: 0, remainingMin: num(pr.mc_remaining_time),
      } : null,
      temps: {
        nozzle: { cur: round1(pr.nozzle_temper), target: round1(pr.nozzle_target_temper) },
        bed: { cur: round1(pr.bed_temper), target: round1(pr.bed_target_temper) },
        chamber: pr.chamber_temper != null ? { cur: round1(pr.chamber_temper), target: 0 } : null,
      },
      materials,
      fan,
      speed: pr.spd_lvl != null ? num(pr.spd_lvl) : null,
      speedPct,
      errorCode,
      errorDetail,
      hms: hmsList,
      camera: { kind: 'frame' },
      updatedAt: Date.now(), error: '',
    };
  }

  /**
   * 任务区块要不要显示。
   * 打印机在空闲时仍会留着上一次的文件名（快造 print_stats.filename、拓竹 subtask_name），
   * 直接显示就会变成「空闲中，但有个 0% 的任务」—— 判断「还在不在打印」时很误导。
   */
  _jobVisible(state) {
    return state === 'printing' || state === 'paused' || state === 'preparing' || state === 'finished';
  }

  _stateText(state) {
    return ({
      idle: '空闲', printing: '打印中', paused: '已暂停', preparing: '准备中', busy: '忙碌',
      finished: '已完成', error: '出错', offline: '离线', connecting: '连接中',
    })[state] || state;
  }

  _dropConnection(id) {
    const ent = this._bambu.get(id);
    if (ent && ent.client) { try { ent.client.close(); } catch (_) { /* 忽略 */ } }
    this._bambu.delete(id);
    const a = this._adapters.get(id);
    if (a) { try { a.disconnect && a.disconnect(); } catch (_) { /* 忽略 */ } }
    this._adapters.delete(id);
    this._adapterFail.delete(id);
  }

  // ------------------------------------------------------------------ 控制

  /** @param {'pause'|'resume'|'stop'} cmd */
  async action(id, cmd) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    const map = { pause: 'pause', resume: 'resume', stop: 'stop' };
    if (!map[cmd]) throw new Error('不支持的操作：' + cmd);

    if (p.kind === 'snapmaker') {
      const mk = new Moonraker({ host: p.ip, port: p.port || 7125 });
      if (cmd === 'pause') await mk.pause();
      else if (cmd === 'resume') await mk.resume();
      else await mk.cancel();
      setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 800);
      return { ok: true };
    }

    if (p.kind !== 'bambu') {
      const a = this._ensureAdapter(p);
      if (cmd === 'pause') await a.pause();
      else if (cmd === 'resume') await a.resume();
      else await a.stop();
      setTimeout(() => { this._pollAdapter(p).catch(() => {}); }, 900);
      return { ok: true };
    }

    const ent = this._bambu.get(p.id);
    if (!ent || !ent.client || !ent.client.connected) throw new Error('还没有连上这台打印机');
    ent.client.command(cmd === 'stop' ? 'stop' : cmd);
    return { ok: true };
  }

  /** 设置喷嘴/热床目标温度。 */
  async setTemp(id, { nozzle, bed, headIndex } = {}) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    // 业务边界在主进程再校验一次：渲染层的 min/max 只是体验层，
    // 温度写错会真的发给打印机（M104 S9999），这里必须挡住。
    const clean = {};
    for (const [key, label, max] of [['nozzle', '喷嘴', 350], ['bed', '热床', 150]]) {
      const v = key === 'nozzle' ? nozzle : bed;
      if (v == null || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error(label + '温度必须是数字');
      if (n < 0) throw new Error(label + '温度不能是负数');
      if (n > max) throw new Error(label + '温度超出安全范围（0–' + max + '℃）');
      clean[key] = Math.round(n);
    }
    if (!Object.keys(clean).length) throw new Error('没有要设置的温度');
    nozzle = clean.nozzle;
    bed = clean.bed;
    const hIdx = (headIndex != null && headIndex !== '' && Number.isInteger(Number(headIndex)) && Number(headIndex) >= 0 && Number(headIndex) <= 3)
      ? Number(headIndex)
      : undefined;
    if (p.kind === 'snapmaker') {
      const mk = new Moonraker({ host: p.ip, port: p.port || 7125 });
      await mk.setTemperature(nozzle, bed, hIdx);
      setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 900);
      return { ok: true };
    }
    if (p.kind === 'bambu') {
      const ent = this._bambu.get(p.id);
      if (!ent || !ent.client || !ent.client.connected) throw new Error('还没有连上这台打印机');
      if (Number.isFinite(Number(nozzle))) ent.client.publish({ print: { sequence_id: String(Date.now()), command: 'gcode_line', param: 'M104 S' + Math.round(Number(nozzle)) } });
      if (Number.isFinite(Number(bed))) ent.client.publish({ print: { sequence_id: String(Date.now() + 1), command: 'gcode_line', param: 'M140 S' + Math.round(Number(bed)) } });
      return { ok: true };
    }
    const a = this._ensureAdapter(p);
    await a.setTemperature(nozzle, bed);
    setTimeout(() => { this._pollAdapter(p).catch(() => {}); }, 900);
    return { ok: true };
  }

  _isMoonraker(p) {
    return !!(p && (p.kind === 'snapmaker' || p.kind === 'moonraker' || p.kind === 'creality' || p.adapter === 'moonraker'));
  }

  _moonrakerFor(p) {
    return new Moonraker({ host: p.ip, port: p.port || 7125 });
  }

  async setSpeed(id, pct) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    const n = Number(pct);
    if (!Number.isFinite(n) || n < 50 || n > 200) {
      throw new Error('打印速度倍率必须在 50%–200% 之间');
    }
    const val = Math.round(n);
    if (p.kind === 'bambu') {
      const ent = this._bambu.get(p.id);
      if (!ent || !ent.client || !ent.client.connected) throw new Error('还没有连上这台打印机');
      const lvl = val <= 75 ? '1' : (val <= 112 ? '2' : (val <= 145 ? '3' : '4'));
      ent.client.publish({ print: { sequence_id: String(Date.now()), command: 'print_speed', param: lvl } });
      return { ok: true, speed: val, level: lvl };
    }
    if (this._isMoonraker(p)) {
      await this._moonrakerFor(p).setSpeed(val);
      setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 800);
      return { ok: true, speed: val };
    }
    throw new Error('当前机型暂不支持调节打印速度');
  }

  async setFan(id, pct) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    const n = Number(pct);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new Error('风扇转速必须在 0%–100% 之间');
    }
    const val = Math.round(n);
    if (p.kind === 'bambu') {
      const ent = this._bambu.get(p.id);
      if (!ent || !ent.client || !ent.client.connected) throw new Error('还没有连上这台打印机');
      const s = Math.round((val / 100) * 255);
      ent.client.publish({ print: { sequence_id: String(Date.now()), command: 'gcode_line', param: 'M106 P1 S' + s } });
      return { ok: true, fan: val };
    }
    if (this._isMoonraker(p)) {
      await this._moonrakerFor(p).setFan(val);
      setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 800);
      return { ok: true, fan: val };
    }
    throw new Error('当前机型暂不支持调节风扇');
  }

  async setLight(id, on) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    const flag = !!on;
    if (p.kind === 'bambu') {
      const ent = this._bambu.get(p.id);
      if (!ent || !ent.client || !ent.client.connected) throw new Error('还没有连上这台打印机');
      ent.client.publish({
        system: {
          sequence_id: String(Date.now()),
          command: 'ledctrl',
          led_node: 'chamber_light',
          led_mode: flag ? 'on' : 'off',
          led_on_time: 500,
          led_off_time: 500,
          loop_times: 0,
          interval_time: 0,
        },
      });
      return { ok: true, light: flag };
    }
    if (this._isMoonraker(p)) {
      await this._moonrakerFor(p).setLight(flag);
      setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 600);
      return { ok: true, light: flag };
    }
    throw new Error('当前机型暂不支持灯光控制');
  }

  async probeRemoteScreen(id, force = false) {
    const p = this.get(id);
    if (!p || !p.ip) return { available: false, url: '' };
    if (p.kind !== 'snapmaker') return { available: false, url: '' };
    if (!this._screenCache) this._screenCache = new Map();
    const key = `${p.id}|${p.ip}`;
    const cached = this._screenCache.get(key);
    if (!force && cached && (Date.now() - cached.at < 60000)) {
      return cached.result;
    }
    const url = `http://${p.ip}/screen/`;
    const available = await new Promise((resolve) => {
      const http = require('http');
      let done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); };
      const req = http.request({ host: p.ip, port: 80, path: '/screen/', method: 'HEAD', timeout: 1500 }, (res) => {
        res.resume();
        finish(res.statusCode >= 200 && res.statusCode < 400);
      });
      req.on('error', () => finish(false));
      req.on('timeout', () => { req.destroy(); finish(false); });
      req.end();
    });
    const result = { available, url: available ? url : '' };
    this._screenCache.set(key, { at: Date.now(), result });
    return result;
  }

  async motion(id, { action, axis, delta, axes } = {}) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (!this._isMoonraker(p)) throw new Error('当前机型暂不支持运动控制');
    const st = this._cache.get(p.id);
    const active = st && ['printing', 'preparing', 'busy'].includes(st.state);
    if (action === 'zOffset') {
      await this._moonrakerFor(p).setZOffset(delta);
      return { ok: true };
    }
    if (active) throw new Error('打印进行中禁止回零或移动轴');
    const mk = this._moonrakerFor(p);
    if (action === 'home') {
      await mk.home(axes || 'XYZ');
      return { ok: true };
    }
    if (action === 'jog') {
      await mk.moveAxis(axis, delta);
      return { ok: true };
    }
    throw new Error('不支持的运动指令：' + String(action || ''));
  }

  async emergencyStop(id) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (p.kind === 'bambu') {
      const ent = this._bambu.get(p.id);
      if (!ent || !ent.client || !ent.client.connected) throw new Error('还没有连上这台打印机');
      ent.client.command('stop');
      return { ok: true };
    }
    if (this._isMoonraker(p)) {
      await this._moonrakerFor(p).emergencyStop();
      setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 800);
      return { ok: true };
    }
    throw new Error('当前机型不支持急停');
  }

  async listFiles(id, limit = 25) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (!this._isMoonraker(p)) throw new Error('当前机型暂不支持读取机载文件');
    const list = await this._moonrakerFor(p).files(Math.max(1, Math.min(100, Number(limit) || 25)));
    return (Array.isArray(list) ? list : []).map((f) => ({
      path: String((f && (f.path || f.filename)) || ''),
      size: Number(f && f.size) || 0,
      modified: Number(f && f.modified) || 0,
    })).filter((f) => f.path);
  }

  async startFile(id, fileName) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (!this._isMoonraker(p)) throw new Error('当前机型暂不支持启动机载文件');
    const clean = String(fileName || '').trim();
    if (!clean || clean.includes('..')) throw new Error('文件名不合法');
    await this._moonrakerFor(p).start(clean);
    setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 1000);
    return { ok: true, fileName: clean };
  }

  async klipperAction(id, { type, name } = {}) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (!this._isMoonraker(p)) throw new Error('仅 Klipper / Moonraker 机型支持此功能');
    const mk = this._moonrakerFor(p);
    if (type === 'excludeObject') {
      await mk.excludeObject(name);
      return { ok: true };
    }
    if (type === 'macro') {
      await mk.runMacro(name);
      return { ok: true };
    }
    throw new Error('不支持的 Klipper 操作');
  }

  /** 从 .gcode.3mf 中抽取目标盘的纯 .gcode 到临时文件（供 Moonraker/Klipper 直接开打） */
  _extractPlateGcode(filePath, plateIndex = 1) {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(filePath);
    const want = Math.max(1, Math.round(Number(plateIndex) || 1));
    const entries = zip.getEntries().filter((e) => e && !e.isDirectory && /\.gcode$/i.test(String(e.entryName || '')));
    if (!entries.length) throw new Error('该 .gcode.3mf 中没有找到可打印的 .gcode 条目');
    const exactRe = new RegExp('(^|[\\/])plate_' + want + '\\.gcode$', 'i');
    const entry = entries.find((e) => exactRe.test(String(e.entryName || ''))) || entries[0];
    const base = path.basename(filePath).replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 80) || 'print';
    const remoteName = entries.length > 1 ? (base + '_p' + want + '.gcode') : (base + '.gcode');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-send-'));
    const tmpPath = path.join(tmpDir, remoteName);
    fs.writeFileSync(tmpPath, entry.getData());
    return {
      tmpPath,
      remoteName,
      cleanup() { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} },
    };
  }

  /** 上传文件并可选立即开始打印。 */
  async sendJob(id, filePath, opts = {}) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (!filePath || !fs.existsSync(filePath)) throw new Error('找不到要发送的文件：' + (filePath || ''));
    const plateIndex = Math.max(1, Math.round(Number(opts.plateIndex) || 1));
    if (p.kind === 'snapmaker') {
      const mk = new Moonraker({ host: p.ip, port: p.port || 7125 });
      let uploadPath = filePath;
      let uploadName = path.basename(filePath);
      let cleanup = null;
      if (/\.gcode\.3mf$/i.test(filePath) || /\.3mf$/i.test(filePath)) {
        const ex = this._extractPlateGcode(filePath, plateIndex);
        uploadPath = ex.tmpPath;
        uploadName = ex.remoteName;
        cleanup = ex.cleanup;
      }
      try {
        const r = await mk.upload(uploadPath, uploadName, opts.start !== false);
        setTimeout(() => { this._pollMoonraker(p).catch(() => {}); }, 1200);
        return { ...(r && typeof r === 'object' ? r : {}), ok: true, uploaded: uploadName, plateIndex, started: opts.start !== false };
      } finally {
        if (cleanup) cleanup();
      }
    }
    if (p.kind === 'bambu') {
      const ent = this._bambu.get(p.id);
      const liveLan = ent && ent.via === 'lan' && ent.client && ent.client.connected ? ent.client : null;
      const a = createAdapter({
        id: p.id, kind: 'bambu', ip: p.ip, serial: p.serial, accessCode: p.accessCode, model: p.model,
      });
      try {
        if (!liveLan) {
          try {
            await a.connect();
          } catch (e) {
            const raw = (e && e.message) || '';
            throw new Error(`拓竹打印机「${p.name || p.ip}」当前离线或未唤醒（${p.ip}），无法发送切片文件。请唤醒打印机或在设备中心确认在线后再试${raw ? '（' + raw + '）' : ''}`);
          }
        }
        return await a.sendJob(filePath, { ...opts, plateIndex, client: liveLan });
      } finally {
        if (!liveLan) { try { await a.disconnect(); } catch (_) { /* 忽略 */ } }
      }
    }
    const a = this._ensureAdapter(p);
    let uploadPath = filePath;
    let cleanup = null;
    if ((p.kind === 'moonraker' || p.kind === 'creality' || p.adapter === 'moonraker')
      && (/\.gcode\.3mf$/i.test(filePath) || /\.3mf$/i.test(filePath))) {
      const ex = this._extractPlateGcode(filePath, plateIndex);
      uploadPath = ex.tmpPath;
      cleanup = ex.cleanup;
    }
    try {
      const r = await a.sendJob(uploadPath, { ...opts, plateIndex });
      setTimeout(() => { this._pollAdapter(p).catch(() => {}); }, 1200);
      return r;
    } finally {
      if (cleanup) cleanup();
    }
  }

  /** 单台测试连接，返回可读结论 */
  async test(id) {
    const p = this.get(id);
    if (!p) throw new Error('找不到这台打印机');
    if (p.kind === 'snapmaker') {
      const mk = new Moonraker({ host: p.ip, port: p.port || 7125 });
      const info = await mk.info();
      const st = info && info.result || {};
      return { ok: true, message: '连接成功 · ' + (st.hostname || p.ip) + ' · 固件 ' + (st.software_version || '—') };
    }
    if (p.kind !== 'bambu') {
      const a = this._ensureAdapter(p);
      try {
        await a.connect();
        const st = await a.getStatus();
        return { ok: true, message: '连接成功 · ' + (st.model || st.name || p.ip) + ' · ' + (st.adapter || '') };
      } catch (e) {
        return { ok: false, message: (e && e.message) || '连接失败' };
      }
    }
    return await new Promise((resolve) => {
      const client = new BambuMqtt({ host: p.ip, serial: p.serial, accessCode: p.accessCode, timeout: 5000 });
      let settled = false;
      const done = (r) => { if (settled) return; settled = true; try { client.close(); } catch (_) {} resolve(r); };
      client.on('connected', () => done({ ok: true, message: '认证通过，打印机在线' }));
      client.on('error', (e) => done({ ok: false, message: e.message }));
      setTimeout(() => done({ ok: false, message: '5 秒内没有响应，检查 IP 与局域网模式' }), 6000);
      client.connect();
    });
  }

  // ------------------------------------------------------------------ 发现

  /** 本机 IPv4 网段，例如 192.168.0（跳过 TUN/VPN 虚拟网卡） */
  _subnet() {
    const { localSubnets } = require('./discovery');
    const subs = localSubnets();
    return subs[0] || '';
  }

  _probe(host, port, timeout = 420) {
    return new Promise((resolve) => {
      const s = new net.Socket();
      let done = false;
      const finish = (ok) => { if (done) return; done = true; s.destroy(); resolve(ok); };
      s.setTimeout(timeout);
      s.once('connect', () => finish(true));
      s.once('timeout', () => finish(false));
      s.once('error', () => finish(false));
      s.connect(port, host);
    });
  }

  /** 网络类错误：值得去扫一遍局域网看 IP 是不是变了 */
  _isNetError(e) {
    const c = (e && e.code) || '';
    return ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET'].includes(c)
      || /超时/.test((e && e.message) || '');
  }

  /**
   * 把底层错误翻成人话。用户看到的「connect ECONNREFUSED 192.168.1.101:8883」
   * 既不知道是什么意思，也不知道该动哪里。
   */
  _bambuErrorText(e, p, via = 'lan') {
    const code = (e && e.code) || '';
    const ip = (p && p.ip) || '';
    if (via === 'cloud') {
      // 云端通道的错误与打印机 IP 无关
      if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ETIMEDOUT') {
        const host = this.cloud ? this.cloud.mqttHost() : 'cn.mqtt.bambulab.com';
        return '拓竹云 MQTT 连不上（' + host + '），稍后自动重试';
      }
      if (/认证失败/.test((e && e.message) || '')) {
        return '云端认证失败：账号 token 可能已过期，请重新登录拓竹账号';
      }
      return (e && e.message) || '云端连接失败';
    }
    if (code === 'ECONNREFUSED') {
      return '连不上 ' + ip + '：这个地址上没有局域网服务。多半是打印机换了 IP，'
        + '或者它现在走的是「云端模式」。处理：在打印机屏幕开启「局域网模式（LAN Only）」，'
        + '或点设备页「拓竹账号」登录改走云端通道';
    }
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
      return '打印机不在线（网络不可达）：' + ip + '。确认打印机已开机且与本机在同一网段；'
        + '若机器只连云端，可点设备页「拓竹账号」登录改走云端通道';
    }
    if (code === 'ETIMEDOUT' || /超时/.test((e && e.message) || '')) {
      return '连接 ' + ip + ' 超时：打印机可能休眠，或未开启『局域网模式』。'
        + '也可点设备页「拓竹账号」改走云端通道';
    }
    if (code === 'ECONNRESET') return '打印机断开了连接：' + ip;
    return (e && e.message) || '连接失败';
  }

  /** 按序列号在本网段找打印机（拓竹证书 CN = 序列号），返回新 IP 或空串 */
  async _findBambuBySerial(serial) {
    if (!serial) return '';
    const subnet = this._subnet();
    if (!subnet) return '';
    const hosts = [];
    for (let i = 1; i <= 254; i++) hosts.push(subnet + '.' + i);
    const cands = [];
    let idx = 0;
    await Promise.all(Array.from({ length: 32 }, async () => {
      for (;;) {
        const i = idx++;
        if (i >= hosts.length) return;
        const h = hosts[i];
        if (await this._probe(h, 8883, 400)) cands.push(h);
      }
    }));
    const want = String(serial).toUpperCase();
    for (const h of cands) {
      const cn = await this._bambuSerial(h, 4000);
      if (cn && cn.toUpperCase() === want) return h;
    }
    return '';
  }

  /** 连不上时尝试自动纠正 IP（DHCP 换地址是很常见的事） */
  async _healBambuIp(p) {
    if (!p || !p.serial) return;
    const last = this._healAt.get(p.id) || 0;
    if (Date.now() - last < BAMBU_HEAL_MS) return;
    const tries = (this._healAt.get(p.id + ':n') || 0) + 1;
    if (tries > BAMBU_HEAL_MAX) return;
    this._healAt.set(p.id, Date.now());
    this._healAt.set(p.id + ':n', tries);
    const ip = await this._findBambuBySerial(p.serial);
    if (!ip || ip === p.ip) return;
    try {
      await this.update(p.id, { ip });
      const st = this._offline({ ...p, ip });
      st.state = 'connecting';
      st.stateText = '连接中';
      st.error = '打印机 IP 已变化，已自动从 ' + p.ip + ' 更新为 ' + ip + '，正在重连…';
      this._cache.set(p.id, st);
      this.emit('update', st);
    } catch (_) { /* 写设置失败就维持原状 */ }
  }

  /** 拓竹的证书 CN 就是序列号，顺手把序列号带回来 */
  _bambuSerial(host, timeout = 6000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); };
      const sock = tls.connect({ host, port: 8883, rejectUnauthorized: false, timeout }, () => {
        const c = sock.getPeerCertificate() || {};
        const cn = (c.subject && c.subject.CN) || '';
        try { sock.destroy(); } catch (_) {}
        finish(/^[0-9A-Z]{12,20}$/i.test(cn) ? cn : '');
      });
      sock.on('error', () => finish(''));
      sock.on('timeout', () => { try { sock.destroy(); } catch (_) {} finish(''); });
      setTimeout(() => finish(''), timeout + 300);
    });
  }

  /** 从本机 Bambu Studio / OrcaSlicer 配置里取访问码（免登录、不用手抄） */
  _bambuAccessCode(serial) {
    if (!serial) return '';
    const cands = [];
    if (process.env.APPDATA) {
      cands.push(path.join(process.env.APPDATA, 'BambuStudio', 'BambuStudio.conf'));
      cands.push(path.join(process.env.APPDATA, 'BambuStudioInternal', 'BambuStudio.conf'));
      cands.push(path.join(process.env.APPDATA, 'OrcaSlicer', 'OrcaSlicer.conf'));
    }
    for (const f of cands) {
      let txt = '';
      try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
      try {
        const parsed = JSON.parse(txt);
        const map = parsed && parsed.access_code;
        if (map && typeof map === 'object' && typeof map[serial] === 'string' && map[serial].trim()) {
          return map[serial].trim();
        }
      } catch (_) {
        // 兼容非严格 JSON 配置文件
        const i = txt.indexOf('"access_code"');
        if (i < 0) continue;
        const seg = txt.slice(i, i + 8000);
        const m = new RegExp('"' + serial + '"\\s*:\\s*"([0-9a-fA-F]{6,12})"').exec(seg);
        if (m) return m[1];
      }
    }
    return '';
  }

  /**
   * 多策略发现：mDNS + SSDP + HTTP 指纹 + 端口/子网扫描，结果去重。
   * opts.timeout 是单端口超时（ms），不是整轮超时。
   */
  async discover(opts = {}) {
    const list = await discoverPrinters(opts);
    const savedList = this.list();
    const known = new Set(savedList.map((p) => p.ip));

    // 先为发现到的拓竹补全本机 Bambu Studio / OrcaSlicer 访问码，并自动修正已保存设备的漂移 IP / 误识别的快造 U1
    for (const d of list) {
      if (d.kind === 'snapmaker') {
        const sameIpMoon = savedList.find((p) => p.kind === 'moonraker' && p.ip === d.host);
        if (sameIpMoon) {
          await this._maybeUpgradeToSnapmaker(sameIpMoon, {
            hostname: d.model || d.name || '',
            isSnapmakerU1: true,
          });
        }
      }
      if (d.kind === 'bambu' && d.serial) {
        const code = this._bambuAccessCode(d.serial) || d.accessCode || '';
        if (code) {
          d.accessCode = code;
          d.needs = [];
          d.autoConnect = true;
        }
        const sameSerial = savedList.find((p) => p.kind === 'bambu' && p.serial === d.serial);
        if (sameSerial && sameSerial.ip !== d.host) {
          try {
            await this.update(sameSerial.id, { ip: d.host, ...(code && !sameSerial.accessCode ? { accessCode: code } : {}) });
            known.add(d.host);
            d.added = true;
          } catch (_) { /* 忽略单台更新失败 */ }
        }
      }
    }

    // 协议允许免凭据直连的（Moonraker / Anycubic 原生 / OctoPrint）以及已读到本机访问码的拓竹，扫描后直接入库
    for (const d of list) {
      if (!d.autoConnect || known.has(d.host)) continue;
      try {
        const item = await this.add({
          kind: d.kind, adapter: d.adapter, name: d.name, ip: d.host, port: d.port,
          model: d.model, serial: d.serial, accessCode: d.accessCode, cameraUrl: d.cameraUrl,
        });
        known.add(item.ip);
        d.added = true;
      } catch (e) {
        d.addError = (e && e.message) || '自动添加失败';
      }
    }
    const connected = new Set(this.snapshot().filter((s) => s.online).map((s) => s.ip));
    return list.map((d) => ({
      ...d,
      accessCode: d.accessCode || '',
      added: known.has(d.host),
      connected: connected.has(d.host),
      id: 'disc:' + d.host,
      ip: d.host,
    }));
  }
}

module.exports = PrinterService;
module.exports.argbToHex = argbToHex;
module.exports.PRINTER_MODES = PRINTER_MODES;
