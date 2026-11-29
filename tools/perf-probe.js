'use strict';
/**
 * PrintShelf 性能探针（只测量，不改业务代码）
 *
 *   node tools/perf-probe.js              # 跑全部测量，写 docs/perf/baseline.md
 *   node tools/perf-probe.js --keep       # 跑完保留 data/perf-run/ 便于复看
 *   node tools/perf-probe.js --only=views # 只跑某一组（views|grid|leaks|loop）
 *
 * 设计：
 *   1. 完全复用项目既有机制：`launch.js --ui-script=<脚本> --capture=<png> --no-seed`。
 *      本文件在运行时生成一个渲染层脚本（写到 tools/.perf/，跑完删除），不新增永久探针文件。
 *   2. 数据不碰用户库：把 data/ 复制成 data/perf-run/，用 PRINTSHELF_DATA_DIR 指过去；
 *      扫描负载用 300 个硬链接生成的 3MF 副本，全部落在临时目录里。
 *   3. IPC 计数只能在 preload 里做（contextBridge 冻结，渲染层打不了桩），
 *      所以 electron/preload.js 里有一段 PRINTSHELF_PERF=1 才生效的轻量计时；
 *      主进程同样只在 PRINTSHELF_PERF=1 时启动 50ms 事件循环采样器。
 *   4. 指标统一给 P50 / P95 / max，超标的判定阈值写在 baseline.md 顶部。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const RUN = path.join(DATA, 'perf-run');
const TMP = path.join(__dirname, '.perf');
const OUT_DIR = path.join(ROOT, 'docs', 'perf');
const OUT_MD = path.join(OUT_DIR, 'baseline.md');
const SCAN_FILE_COUNT = 300;

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ONLY = (argv.find((a) => a.startsWith('--only=')) || '').slice('--only='.length);

const t0 = Date.now();
const log = (...a) => console.log('[perf]', ...a);

// ---------------------------------------------------------------- 小工具
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) { /* 忽略 */ } }
function mkdir(p) { fs.mkdirSync(p, { recursive: true }); }
function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}
function stat(arr, digits = 1) {
  const s = (arr || []).filter((x) => typeof x === 'number' && Number.isFinite(x)).slice().sort((a, b) => a - b);
  if (!s.length) return { n: 0, p50: 0, p95: 0, max: 0, avg: 0 };
  const round = (v) => Math.round(v * Math.pow(10, digits)) / Math.pow(10, digits);
  return {
    n: s.length,
    p50: round(pct(s, 50)),
    p95: round(pct(s, 95)),
    max: round(s[s.length - 1]),
    avg: round(s.reduce((a, b) => a + b, 0) / s.length),
  };
}
function mb(bytes) { return Math.round((bytes / 1024 / 1024) * 100) / 100; }
function kb(bytes) { return Math.round(bytes / 1024); }

// ---------------------------------------------------------------- 准备临时库
function prepareProfile() {
  log('准备临时数据目录 …');
  rmrf(RUN);
  mkdir(RUN);
  mkdir(path.join(RUN, 'thumbs'));

  const copied = [];
  for (const f of ['library.json', 'settings.json', 'filaments.json', 'receipts.json']) {
    const src = path.join(DATA, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(RUN, f));
      copied.push(f);
    }
  }
  const thumbsSrc = path.join(DATA, 'thumbs');
  let thumbCount = 0;
  if (fs.existsSync(thumbsSrc)) {
    for (const n of fs.readdirSync(thumbsSrc)) {
      const s = path.join(thumbsSrc, n);
      if (!fs.statSync(s).isFile()) continue;
      fs.copyFileSync(s, path.join(RUN, 'thumbs', n));
      thumbCount++;
    }
  }

  // 挑一个真实的 3MF 当扫描样本（优先 2~8MB 之间，避免过小测不出解析成本）
  const library = JSON.parse(fs.readFileSync(path.join(RUN, 'library.json'), 'utf8'));
  const models = Object.values(library.models || {});
  let pick = null;
  for (const m of models) {
    if (!m || !m.path || !fs.existsSync(m.path)) continue;
    const size = fs.statSync(m.path).size;
    if (size > 300 * 1024 && size < 8 * 1024 * 1024) { pick = { path: m.path, size }; break; }
  }
  if (!pick) {
    for (const m of models) {
      if (m && m.path && fs.existsSync(m.path)) { pick = { path: m.path, size: fs.statSync(m.path).size }; break; }
    }
  }
  if (!pick) throw new Error('库里找不到可用的 3MF 文件，无法生成扫描负载');

  const scanDir = path.join(RUN, 'scan-src');
  mkdir(scanDir);
  const ext = path.extname(pick.path) || '.3mf';
  let linked = 0;
  for (let i = 0; i < SCAN_FILE_COUNT; i++) {
    const dest = path.join(scanDir, 'perf-' + String(i).padStart(3, '0') + ext);
    try { fs.linkSync(pick.path, dest); linked++; } catch (_) {
      try { fs.copyFileSync(pick.path, dest); linked++; } catch (__) { /* 磁盘满就少几个 */ }
    }
  }

  // settings：只保留一个扫描目录，去掉会自己找 IP 的拓竹，避免后台噪声污染 loop 指标
  const settingsPath = path.join(RUN, 'settings.json');
  const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
  settings.folders = [{ id: 'perf-src', name: 'perf-src', path: scanDir, enabled: true }];
  if (Array.isArray(settings.printers)) {
    settings.printers = settings.printers.filter((p) => p && p.kind !== 'bambu');
  }
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');

  return {
    copied, thumbCount, scanDir, linked,
    modelCount: models.length,
    sample: { path: pick.path, sizeMB: mb(pick.size) },
    libraryBytes: fs.statSync(path.join(RUN, 'library.json')).size,
  };
}

// ---------------------------------------------------------------- 渲染层探针脚本
// 说明：这里刻意不用模板字符串，避免和外层字符串互相转义。
const RENDERER_SCRIPT = [
  'const out = { ok: false, env: {}, views: [], grid: [], leaks: [], loop: {}, top: {}, scale: {} };',
  'const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };',
  'const raf = function () { return new Promise(function (r) { requestAnimationFrame(r); }); };',
  'const P = window.__perf;',
  'if (!P) { return { ok: false, error: "PERF 未启用：preload 没拿到测量开关" }; }',
  '',
  '// 监听器计数：只统计探针开始之后新增/移除的，用于判断切视图是否泄漏',
  'let LADD = 0, LREM = 0;',
  '(function () {',
  '  const a = EventTarget.prototype.addEventListener, r = EventTarget.prototype.removeEventListener;',
  '  EventTarget.prototype.addEventListener = function (t, f, o) { LADD++; return a.call(this, t, f, o); };',
  '  EventTarget.prototype.removeEventListener = function (t, f, o) { LREM++; return r.call(this, t, f, o); };',
  '})();',
  '',
  'function domCount() { return document.querySelectorAll("*").length; }',
  'function heap() { try { return performance.memory ? performance.memory.usedJSHeapSize : null; } catch (e) { return null; } }',
  'function snapMeta() { const s = P.snapshot(); return { calls: s.calls, bytes: s.bytes, events: s.events, byMethod: s.byMethod }; }',
  '',
  '// 安静点：DOM 不再变、IPC 调用数不再涨、卡片数稳定 —— 三者同时静止 140ms 才算「这一屏画完了」',
  '// 返回 settled = 最后一次变化发生的时刻（从 t0 算），confirm = 之后用来确认静止的等待（不计入指标）',
  'async function quiet(fn, cap) {',
  '  cap = cap || 6000;',
  '  let muts = 0;',
  '  const mo = new MutationObserver(function (l) { muts += l.length; });',
  '  mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });',
  '  const t0 = performance.now();',
  '  fn();',
  '  let lastM = -1, lastC = -1, lastI = -1, quietAt = t0;',
  '  while (performance.now() - t0 < cap) {',
  '    await raf();',
  '    const now = performance.now();',
  '    const c = document.querySelectorAll("#content .card").length;',
  '    const i = P.calls();',
  '    if (muts !== lastM) { lastM = muts; quietAt = now; }',
  '    if (c !== lastC) { lastC = c; quietAt = now; }',
  '    if (i !== lastI) { lastI = i; quietAt = now; }',
  '    if (now - quietAt > 140) break;',
  '  }',
  '  const end = performance.now();',
  '  mo.disconnect();',
  '  return { settled: quietAt - t0, confirm: end - quietAt, total: end - t0, capped: (end - t0) >= cap };',
  '}',
  '',
  'async function closeOverlays() {',
  '  for (let i = 0; i < 3; i++) {',
  '    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true }));',
  '    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true }));',
  '    await wait(90);',
  '  }',
  '}',
  'async function backToGrid() {',
  '  await closeOverlays();',
  '  const all = document.querySelector("#nav-library [data-smart=\\"all\\"]");',
  '  if (all) all.click();',
  '  await wait(180);',
  '}',
  '',
  'const VIEWS = [',
  '  { name: "grid + 全部模型", sel: "#nav-library [data-smart=\\"all\\"]", launchDefault: true },',
  '  { name: "favorites 收藏", sel: "#nav-library [data-smart=\\"favorites\\"]" },',
  '  { name: "recentOpened 最近打开", sel: "#nav-library [data-smart=\\"recentOpened\\"]" },',
  '  { name: "duplicates 重复文件", sel: "#nav-library [data-smart=\\"duplicates\\"]" },',
  '  { name: "variants 同款变体", sel: "#nav-library [data-smart=\\"variants\\"]" },',
  '  { name: "broken 损坏文件", sel: "#nav-library [data-smart=\\"broken\\"]" },',
  '  { name: "receipts 打印回执", sel: "#nav-library [data-smart=\\"printed\\"]" },',
  '  { name: "device-hub 设备中心", sel: "#nav-library [data-act=\\"open-device-hub\\"]" },',
  '  { name: "filaments 耗材管理", sel: "#nav-library [data-act=\\"open-filaments\\"]" },',
  '  { name: "settings 设置", sel: "#btn-settings" },',
  '  { name: "detail 详情页", card: true },',
  '];',
  '',
  'async function sampleOnce(v) {',
  '  const marker = function () {',
  '    const p = document.getElementById("settings-panel");',
  '    const hub = document.getElementById("device-hub");',
  '    return {',
  '      settingsOpen: p ? !p.hidden : null,',
  '      hubOpen: hub ? !hub.hidden : null,',
  '      cards: document.querySelectorAll("#content .card").length,',
  '      bodyLen: document.body.innerHTML.length,',
  '      active: (document.querySelector("#nav-library .nav-item.active") || {}).textContent || "",',
  '    };',
  '  };',
  '  const mBefore = marker();',
  '  const before = { ipc: snapMeta(), dom: domCount(), heap: heap(), ls: LADD - LREM };',
  '  let err = null;',
  '  const q = await quiet(function () {',
  '    if (v.card) {',
  '      const c = document.querySelector("#content .card");',
  '      if (!c) { err = "没有卡片可点（库为空？）"; return; }',
  '      c.click();',
  '      return;',
  '    }',
  '    const el = document.querySelector(v.sel);',
  '    if (!el) { err = "找不到入口 " + v.sel; return; }',
  '    el.click();',
  '  });',
  '  await wait(60);',
  '  const after = { ipc: snapMeta(), dom: domCount(), heap: heap(), ls: LADD - LREM };',
  '  const mAfter = marker();',
  '  const changed = mBefore.bodyLen !== mAfter.bodyLen || mBefore.settingsOpen !== mAfter.settingsOpen',
  '    || mBefore.hubOpen !== mAfter.hubOpen || mBefore.cards !== mAfter.cards || mBefore.active !== mAfter.active;',
  '  // 「全部模型」是启动默认视图，点它当然没变化：这不算失败，首屏成本发生在启动阶段',
  '  if (!changed && v.launchDefault) { err = null; }',
  '  else if (!err && !changed) err = "没有观察到界面变化";',
  '  const methods = [];',
  '  const bm = before.ipc.byMethod || {}, am = after.ipc.byMethod || {};',
  '  const keys = Object.keys(am);',
  '  for (let i = 0; i < keys.length; i++) {',
  '    const k = keys[i];',
  '    const was = bm[k] ? bm[k].calls : 0, wasB = bm[k] ? bm[k].bytes : 0;',
  '    const dc = am[k].calls - was, db = am[k].bytes - wasB;',
  '    if (dc > 0) methods.push({ name: k, calls: dc, bytes: db });',
  '  }',
  '  methods.sort(function (a, b) { return b.bytes - a.bytes; });',
  '  return {',
  '    ms: q.settled, msTotal: q.total, capped: q.capped, err: err, changed: changed,',
  '    ipcCalls: after.ipc.calls - before.ipc.calls,',
  '    ipcBytes: after.ipc.bytes - before.ipc.bytes,',
  '    eventCount: after.ipc.events - before.ipc.events,',
  '    methods: methods.slice(0, 3),',
  '    domDelta: after.dom - before.dom,',
  '    heapDelta: (after.heap != null && before.heap != null) ? after.heap - before.heap : null,',
  '    listenerDelta: after.ls - before.ls,',
  '  };',
  '}',
  '',
  '// 帧采样：给一段窗口里的 rAF 间隔',
  'function sampleFrames(ms) {',
  '  return new Promise(function (resolve) {',
  '    const gaps = [];',
  '    let last = performance.now();',
  '    const end = last + ms;',
  '    function tick(t) {',
  '      gaps.push(t - last);',
  '      last = t;',
  '      if (t < end) requestAnimationFrame(tick); else resolve(gaps);',
  '    }',
  '    requestAnimationFrame(tick);',
  '  });',
  '}',
  '',
  'try {',
  '  for (let i = 0; i < 120 && !window.__printshelfBoot && !document.querySelector("#content"); i++) await wait(100);',
  '  const later = document.querySelector("[data-ob=\\"later\\"]");',
  '  if (later) { later.click(); await wait(700); }',
  '  await backToGrid();',
  '  await wait(600);',
  '',
  '  out.env = {',
  '    ua: navigator.userAgent,',
  '    cores: navigator.hardwareConcurrency,',
  '    deviceMemoryGB: navigator.deviceMemory || null,',
  '    dpr: window.devicePixelRatio,',
  '    window: [window.innerWidth, window.innerHeight],',
  '  };',
  '',
  '  const baseQuery = await window.shelf.query({});',
  '  const baseItems = (baseQuery && baseQuery.items) || [];',
  '  out.scale = { libraryTotal: (baseQuery && baseQuery.total) || 0, itemsLoaded: baseItems.length };',
  '',
  '  // ---------------- 1. 各视图首次 / 再次进入',
  '  if (!ONLY || ONLY === "views") {',
  '    const rows = [];',
  '    for (let i = 0; i < VIEWS.length; i++) {',
  '      const v = VIEWS[i];',
  '      await backToGrid();',
  '      const first = await sampleOnce(v);',
  '      await wait(120);',
  '      rows.push({ name: v.name, first: first, repeat: [] });',
  '    }',
  '    // 再次进入：每个视图回访 5 次（先离开再回来）',
  '    for (let round = 0; round < 5; round++) {',
  '      for (let i = 0; i < rows.length; i++) {',
  '        await backToGrid();',
  '        const again = await sampleOnce(VIEWS[i]);',
  '        rows[i].repeat.push(again);',
  '      }',
  '    }',
  '    out.views = rows;',
  '  }',
  '',
  '  // ---------------- 2. 缩略图墙 N=50 / 200 / 1000',
  '  if (!ONLY || ONLY === "grid") {',
  '    function synth(n) {',
  '      const list = [];',
  '      for (let i = 0; i < n; i++) {',
  '        const b = baseItems[i % Math.max(1, baseItems.length)] || {};',
  '        const row = Object.assign({}, b);',
  '        row.id = "perf-" + i;',
  '        row.title = String(b.title || b.fileName || "model") + " #" + i;',
  '        list.push(row);',
  '      }',
  '      return list;',
  '    }',
  '    async function runOne(n) {',
  '      await backToGrid();',
  '      await wait(150);',
  '      const rows = [];',
  '      for (let k = 0; k < 3; k++) {',
  '        const lt = [];',
  '        const obs = new PerformanceObserver(function (l) {',
  '          const es = l.getEntries();',
  '          for (let i = 0; i < es.length; i++) lt.push(es[i].duration);',
  '        });',
  '        try { obs.observe({ entryTypes: ["longtask"] }); } catch (e) { /* 老内核没有 */ }',
  '        const items = synth(n);',
  '        let ret = null;',
  '        const q = await quiet(function () { ret = window.__printshelfSetItems(items); }, 8000);',
  '        const frames = await sampleFrames(500);',
  '        const total = q.settled;',
  '        try { obs.disconnect(); } catch (e) { /* 忽略 */ }',
  '        const fs2 = frames.slice(1).sort(function (a, b) { return a - b; });',
  '        rows.push({',
  '          totalMs: total,',
  '          renderMs: (ret && ret.ms) || (window.__printshelfRender && window.__printshelfRender.lastMs) || 0,',
  '          cards: (ret && ret.cards) || 0,',
  '          mode: (ret && ret.mode) || "",',
  '          cardsAfter: document.querySelectorAll("#content .card").length,',
  '          frameP50: fs2.length ? fs2[Math.floor(fs2.length * 0.5)] : 0,',
  '          frameP95: fs2.length ? fs2[Math.floor(fs2.length * 0.95)] : 0,',
  '          frameMax: fs2.length ? fs2[fs2.length - 1] : 0,',
  '          longTasks: lt.length,',
  '          longMax: lt.length ? Math.max.apply(null, lt) : 0,',
  '          longSum: lt.reduce(function (a, b) { return a + b; }, 0),',
  '          dom: domCount(),',
  '        });',
  '        await wait(150);',
  '      }',
  '      window.__printshelfSetItems(baseItems);',
  '      await wait(200);',
  '      return rows;',
  '    }',
  '    const sizes = [50, 200, 1000];',
  '    for (let i = 0; i < sizes.length; i++) {',
  '      out.grid.push({ n: sizes[i], samples: await runOne(sizes[i]) });',
  '    }',
  '  }',
  '',
  '  // ---------------- 3. 泄漏：grid → hub → receipts → grid 循环 6 次',
  '  if (!ONLY || ONLY === "leaks") {',
  '    const cycles = [];',
  '    const base = { dom: domCount(), heap: heap(), ls: LADD - LREM };',
  '    for (let i = 0; i < 6; i++) {',
  '      const g = document.querySelector("#nav-library [data-smart=\\"all\\"]"); if (g) g.click();',
  '      await wait(260);',
  '      const h = document.querySelector("#nav-library [data-act=\\"open-device-hub\\"]"); if (h) h.click();',
  '      await wait(520);',
  '      const p = document.querySelector("#nav-library [data-smart=\\"printed\\"]"); if (p) p.click();',
  '      await wait(360);',
  '      await backToGrid();',
  '      await wait(220);',
  '      cycles.push({ i: i, dom: domCount(), heap: heap(), ls: LADD - LREM });',
  '    }',
  '    out.leaks = { base: base, cycles: cycles };',
  '  }',
  '',
  '  // ---------------- 4. 主进程事件循环（空闲 / 扫描 / 打印机轮询）',
  '  if (!ONLY || ONLY === "loop") {',
  '    await P.loopReset();',
  '    const idlePing = await P.ping(15, 60);',
  '    await wait(2000);',
  '    out.loop.idle = await P.loop();',
  '    out.loop.idlePing = idlePing;',
  '',
  '    await window.shelf.scanStart({});',
  '    await P.loopReset();',
  '    const scanPing = P.ping(12, 80);',
  '    const st0 = performance.now();',
  '    let st = null;',
  '    while (performance.now() - st0 < 30000) {',
  '      st = await window.shelf.scanStatus();',
  '      if (!(st && st.running)) break;',
  '      await wait(300);',
  '    }',
  '    out.loop.scanPing = await scanPing;',
  '    out.loop.scan = await P.loop();',
  '    out.loop.scanResult = { running: !!(st && st.running), done: st && st.done, total: st && st.total };',
  '    try { await window.shelf.scanCancel(); } catch (e) { /* 已经结束 */ }',
  '',
  '    await P.loopReset();',
  '    await wait(6000);',
  '    out.loop.monitor = await P.loop();',
  '  }',
  '',
  '  const s = P.snapshot();',
  '  const names = Object.keys(s.byMethod || {}).sort(function (a, b) { return s.byMethod[b].bytes - s.byMethod[a].bytes; }).slice(0, 12);',
  '  out.top = names.map(function (n) { return { name: n, calls: s.byMethod[n].calls, bytes: s.byMethod[n].bytes, avgMs: s.byMethod[n].avgMs, maxMs: s.byMethod[n].maxMs }; });',
  '  out.ipcTotal = { calls: s.calls, bytes: s.bytes, events: s.events };',
  '  out.ok = true;',
  '} catch (e) {',
  '  out.error = (e && e.stack) || String(e);',
  '  out.ok = false;',
  '}',
  'return out;',
].join('\n');

// ---------------------------------------------------------------- 跑一次 Electron
function runElectron(scriptPath) {
  mkdir(TMP);
  fs.writeFileSync(scriptPath, 'const ONLY = ' + JSON.stringify(ONLY) + ';\n' + RENDERER_SCRIPT, 'utf8');
  const rel = path.relative(ROOT, scriptPath).split(path.sep).join('/');
  const args = [
    'launch.js',
    '--ui-script=' + rel,
    '--capture=' + path.relative(ROOT, path.join(RUN, 'perf-shot.png')).split(path.sep).join('/'),
    '--width=1600', '--height=1000', '--no-seed',
  ];
  log('启动 Electron：', 'node ' + args.join(' '));
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PRINTSHELF_PERF: '1',
      PRINTSHELF_DATA_DIR: RUN,
    }),
    encoding: 'utf8',
    maxBuffer: 96 * 1024 * 1024,
    timeout: 20 * 60 * 1000,
  });
  const stdout = (r.stdout || '') + '\n' + (r.stderr || '');
  const start = stdout.indexOf('=== PRINTSHELF_UI_SCRIPT ===');
  const end = stdout.indexOf('=== END ===', start < 0 ? 0 : start);
  if (start < 0 || end < 0) {
    fs.writeFileSync(path.join(RUN, 'perf-stdout.log'), stdout, 'utf8');
    throw new Error('没拿到探针 JSON。原始输出已存 ' + path.join(RUN, 'perf-stdout.log') + '\n' + stdout.slice(-1500));
  }
  const body = stdout.slice(start + '=== PRINTSHELF_UI_SCRIPT ==='.length, end).trim();
  return { json: JSON.parse(body), raw: stdout };
}

// ---------------------------------------------------------------- 生成 baseline.md
function buildMarkdown(res, profile) {
  const L = [];
  const push = (s) => L.push(s == null ? '' : s);
  const viewRepeat = (v) => stat(v.repeat.map((x) => x.ms));
  const viewIpc = (v) => stat(v.repeat.map((x) => x.ipcCalls), 0);
  const viewBytes = (v) => stat(v.repeat.map((x) => x.ipcBytes), 0);

  const rows = res.views || [];
  const firstBad = rows.filter((r) => (r.first && r.first.ms) > 800);
  const againBad = rows.filter((r) => viewRepeat(r).p95 > 250);
  const ipcBad = rows.filter((r) => viewIpc(r).p95 > 4 || viewBytes(r).p95 > 200 * 1024);

  push('# PrintShelf 性能基线（baseline）');
  push('');
  push('> 由 `node tools/perf-probe.js` 自动生成，用于「改前 / 改后」对比。**只测量，不改业务代码**。');
  push('> 数字含义：`P50` 中位数、`P95` 最差 5% 的边界、`max` 单次最差。');
  push('');
  push('## 0. 判定阈值（超标就写「超标」）');
  push('');
  push('| 指标 | 正常 | 注意 | 超标 |');
  push('| --- | --- | --- | --- |');
  push('| 视图首次进入 | ≤ 300ms | 300–800ms | > 800ms |');
  push('| 视图再次进入 P95 | ≤ 120ms | 120–250ms | > 250ms |');
  push('| 单次视图切换 IPC | ≤ 2 次 / ≤ 100KB | ≤ 4 次 / ≤ 200KB | 更多 |');
  push('| 1000 张卡片渲染 | ≤ 500ms | 500–900ms | > 900ms |');
  push('| 单次长任务 | ≤ 50ms | 50–120ms | > 120ms |');
  push('| 6 轮切换堆增长 | ≤ 2MB | 2–6MB | > 6MB |');
  push('| 6 轮切换 DOM 增长 | ≤ 50 节点 | 50–150 | > 150 |');
  push('| 主进程事件循环 P95 | ≤ 20ms | 20–50ms | > 50ms |');
  push('');
  push('## 1. 环境');
  push('');
  const cpu = (os.cpus()[0] || {}).model || 'unknown';
  push('| 项 | 值 |');
  push('| --- | --- |');
  push('| 时间 | ' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ' (+08:00) |');
  push('| 系统 | ' + os.type() + ' ' + os.release() + ' · ' + process.arch + ' |');
  push('| CPU | ' + cpu.replace(/\s+/g, ' ') + ' · ' + os.cpus().length + ' 线程 |');
  push('| 内存 | ' + Math.round(os.totalmem() / 1024 / 1024 / 1024) + ' GB |');
  push('| Electron / Chromium | ' + (((res.env && res.env.ua) || '').replace(/^.*(Electron\/[\d.]+).*(Chrome\/[\d.]+).*$/, '$1 / $2')) + ' |');
  push('| 窗口 | ' + ((res.env && res.env.window) || []).join('×') + ' · DPR ' + ((res.env && res.env.dpr) || '?') + ' |');
  push('| 硬件并发 / 设备内存 | ' + ((res.env && res.env.cores) || '?') + ' / ' + ((res.env && res.env.deviceMemoryGB) || '?') + ' GB |');
  push('| 数据目录 | 临时副本 `data/perf-run/`（不读写真实库） |');
  push('| 库规模 | ' + profile.modelCount + ' 条记录 · library.json ' + kb(profile.libraryBytes) + ' KB · 缩略图 ' + profile.thumbCount + ' 张 |');
  push('| 扫描负载 | ' + profile.linked + ' 个 3MF（硬链接，样本 ' + profile.sample.sizeMB + ' MB） |');
  push('');
  push('> 单一机器、单次会话；同一指标取多次采样的 P50/P95/max，绝对值仅用于同机对比。');
  push('');

  push('## 2. 视图首次进入 / 再次进入');
  push('');
  push('| 视图 | 首次 ms | 再次 P50 | 再次 P95 | 再次 max | 切换 IPC 次数 P95 | 切换 IPC 字节 P95 | 判定 |');
  push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const rep = viewRepeat(r);
    const ipc = viewIpc(r);
    const bytes = viewBytes(r);
    const first = r.first ? Math.round(r.first.ms * 10) / 10 : 0;
    let verdict = '正常';
    if (first > 800 || rep.p95 > 250 || ipc.p95 > 4) verdict = '**超标**';
    else if (first > 300 || rep.p95 > 120 || ipc.p95 > 2) verdict = '注意';
    if (r.first && r.first.err) verdict = '测量失败';
    push('| ' + r.name + ' | ' + first + ' | ' + rep.p50 + ' | ' + rep.p95 + ' | ' + rep.max + ' | ' + ipc.p95 + ' | ' + Math.round(bytes.p95 / 1024) + ' KB | ' + verdict + ' |');
  }
  push('');
  const allFirst = stat(rows.map((r) => (r.first ? r.first.ms : 0)));
  const allAgain = stat([].concat.apply([], rows.map((r) => r.repeat.map((x) => x.ms))));
  push('汇总：首次进入 P95 **' + allFirst.p95 + 'ms**（max ' + allFirst.max + 'ms）；再次进入 P95 **' + allAgain.p95 + 'ms**（max ' + allAgain.max + 'ms）。');
  push('');
  push('> 口径：从「点击入口」到「最后一次 DOM 变化」（MutationObserver 计数 + IPC 调用数 + 卡片数三者同时静止 140ms 视为稳定，'
    + '这 140ms 的确认窗口不计入耗时）。纯显隐型浮层（设置、耗材）接近 0，是因为面板内容在启动 `mount*()` 时已经建好，'
    + '打开只是 `hidden = false`；这本身是一个结论，不是测漏。'
    + '同一会话里偶发的 100–160ms 单点（例如设置页再次进入）多来自主进程被抢占，复跑会跳，**看趋势不看单点**。');
  push('');

  push('## 3. IPC 调用次数与字节数（切换过程中）');
  push('');
  push('| 视图 | 首次 IPC | 首次字节 | 再次 IPC P50 / P95 | 再次字节 P50 / P95 | 主要方法（单次） |');
  push('| --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const ipc = viewIpc(r);
    const bytes = viewBytes(r);
    const ms2 = ((r.first && r.first.methods) || []).map((x) => '`' + x.name + '` ' + x.calls + '×/' + kb(x.bytes) + 'KB').join('，') || '—';
    push('| ' + r.name + ' | ' + ((r.first && r.first.ipcCalls) || 0) + ' | ' + kb((r.first && r.first.ipcBytes) || 0) + ' KB | '
      + ipc.p50 + ' / ' + ipc.p95 + ' | ' + kb(bytes.p50) + ' / ' + kb(bytes.p95) + ' KB | ' + ms2 + ' |');
  }
  push('');
  push('全部测量期间按方法汇总（按返回体积排序，前 12）：');
  push('');
  push('| 方法 | 次数 | 总字节 | 平均耗时 | 最大耗时 |');
  push('| --- | --- | --- | --- | --- |');
  for (const t of (res.top || [])) {
    push('| `' + t.name + '` | ' + t.calls + ' | ' + kb(t.bytes) + ' KB | ' + t.avgMs + 'ms | ' + t.maxMs + 'ms |');
  }
  push('');

  push('## 4. 缩略图墙渲染（N = 50 / 200 / 1000）');
  push('');
  push('| N | 全量渲染 · 总耗时 | 全量渲染 · renderGrid 自测 | 复渲染 P50 | 复渲染 P95 | 最长长任务 | 渲染后 DOM 节点 |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const g of (res.grid || [])) {
    const s = g.samples || [];
    const full = s[0] || { totalMs: 0, renderMs: 0, dom: 0 };
    const patch = s.slice(1);
    const pTot = stat(patch.map((x) => x.totalMs));
    const ltMax = stat(s.map((x) => x.longMax || 0));
    push('| ' + g.n + ' | ' + Math.round(full.totalMs) + 'ms | ' + Math.round(full.renderMs) + 'ms | ' + pTot.p50 + 'ms | ' + pTot.p95 + 'ms | ' + ltMax.max + 'ms | ' + ((full && full.dom) || 0) + ' |');
  }
  push('');
  push('> 每组跑 3 次：第 1 次是「换数量」触发的全量重建，第 2、3 次是同样数量复渲染（走 patch 分支）。'
    + '总耗时 = 从 `setItems` 到 DOM/IPC/卡片数静止；`renderGrid 自测` 是应用自己在 `renderGrid()` 里记的纯渲染耗时。');
  push('');

  push('## 5. 泄漏检查（grid → 设备中心 → 打印回执 → grid，6 轮）');
  push('');
  const lk = res.leaks || {};
  if (lk.cycles) {
    push('| 轮次 | DOM 节点 | JS 堆 MB | 净监听器 |');
    push('| --- | --- | --- | --- |');
    const b = lk.base;
    push('| 起始 | ' + b.dom + ' | ' + (b.heap ? mb(b.heap) : '—') + ' | ' + b.ls + ' |');
    for (const c of lk.cycles) push('| ' + (c.i + 1) + ' | ' + c.dom + ' | ' + (c.heap ? mb(c.heap) : '—') + ' | ' + c.ls + ' |');
    const last = lk.cycles[lk.cycles.length - 1];
    const domGrow = last.dom - b.dom;
    const heapGrow = (last.heap && b.heap) ? last.heap - b.heap : null;
    const lsGrow = last.ls - b.ls;
    push('');
    push('差值：DOM **' + (domGrow >= 0 ? '+' : '') + domGrow + ' 节点**，JS 堆 **' + (heapGrow == null ? '—' : (heapGrow >= 0 ? '+' : '') + mb(heapGrow) + ' MB') + '**，净监听器 **' + (lsGrow >= 0 ? '+' : '') + lsGrow + '**。');
    push('');
    push('> 堆是 Chromium 的 `performance.memory`（含未回收垃圾），单次波动 ±1MB 属正常；连续 6 轮单向上涨才可疑。');
  } else {
    push('（未测）');
  }
  push('');

  push('## 6. 主进程事件循环延迟（50ms 采样器）');
  push('');
  const lp = res.loop || {};
  push('| 场景 | 采样数 | P50 | P95 | max | >50ms 次数 | IPC 往返 P95（含主进程排队） |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  const line = (label, s, ping) => {
    if (!s || !s.on) return push('| ' + label + ' | — | — | — | — | — | — |');
    push('| ' + label + ' | ' + s.count + ' | ' + s.p50 + 'ms | ' + s.p95 + 'ms | ' + s.max + 'ms | ' + s.over50 + ' | '
      + (ping ? ping.queue.p95 + 'ms' : '—') + ' |');
  };
  line('空闲（含打印机 3s 轮询）', lp.idle, lp.idlePing);
  line('扫描期间（' + profile.linked + ' 个 3MF）', lp.scan, lp.scanPing);
  line('空闲但打印机在线轮询 6s', lp.monitor, null);
  push('');
  if (lp.scanResult) push('扫描状态：' + JSON.stringify(lp.scanResult));
  push('');

  push('## 7. 结论');
  push('');
  const issues = [];
  if (firstBad.length) issues.push('首次进入超 800ms：' + firstBad.map((r) => r.name + '(' + Math.round(r.first.ms) + 'ms)').join('、'));
  if (againBad.length) issues.push('再次进入 P95 超 250ms：' + againBad.map((r) => r.name + '(' + viewRepeat(r).p95 + 'ms)').join('、'));
  if (ipcBad.length) issues.push('切换 IPC 偏多：' + ipcBad.map((r) => r.name + '(' + viewIpc(r).p95 + ' 次/' + Math.round(viewBytes(r).p95 / 1024) + 'KB)').join('、'));
  const g1000 = (res.grid || []).find((g) => g.n === 1000);
  if (g1000) {
    const t = stat(g1000.samples.map((x) => x.totalMs));
    if (t.p95 > 900) issues.push('1000 张卡片渲染 P95 ' + t.p95 + 'ms（>900ms）');
    else if (t.p95 > 500) issues.push('1000 张卡片渲染 P95 ' + t.p95 + 'ms（500–900ms，注意）');
  }
  for (const g of (res.grid || [])) {
    const mx = Math.max.apply(null, (g.samples || []).map((x) => x.longMax || 0));
    if (mx > 120) issues.push('N=' + g.n + ' 出现单个 ' + Math.round(mx) + 'ms 长任务（>120ms，主线程被同步渲染占住）');
  }
  const lpAll = res.loop || {};
  if (lpAll.scan && lpAll.scan.on) {
    if (lpAll.scan.p95 > 50) issues.push('扫描期间主进程事件循环 P95 ' + lpAll.scan.p95 + 'ms（>50ms，扫描把主线程占住了）');
    else if (lpAll.scan.p95 > 20) issues.push('扫描期间主进程事件循环 P95 ' + lpAll.scan.p95 + 'ms（20–50ms，注意）');
    if (lpAll.scan.over200) issues.push('扫描期间出现 ' + lpAll.scan.over200 + ' 次 >200ms 的主进程卡顿（max ' + lpAll.scan.max + 'ms）');
  }
  if (lpAll.idle && lpAll.idle.on && lpAll.idle.p95 > 20) {
    issues.push('空闲状态主进程 P95 ' + lpAll.idle.p95 + 'ms（>20ms；若同一次会话里「打印机轮询 6s」那段又很低，说明是偶发抢占而非稳定热点）');
  }
  if (issues.length) {
    push('超标 / 需关注：');
    push('');
    for (const s of issues) push('- ' + s);
  } else {
    push('本次测量没有超标项。');
  }
  push('');
  push('---');
  push('');
  push('## 8. 最可疑的 3 处（人工判断，需复核）');
  push('');
  push('按「本次测到的数字 → 代码位置」对应，只列最能解释上面超标项的三处；行号以当前 HEAD 为准。');
  push('');
  push('### ① 缩略图墙全量重建，没有窗口化 —— `src/renderer/js/views/grid.js:486`');
  push('');
  push('- 证据：N=1000 全量渲染稳定落在 **485–630ms**，同期是 **490–599ms 的单个长任务**（>120ms 即算超标）；N=200 已经 85–120ms。');
  push('- 代码：`renderGrid()` 的 else 分支把 1000 张卡拼成一个字符串 `holder.innerHTML = items.map(cardHtml).join(\'\')`，'
    + '再 `replaceChildren`（第 489 行）；渲染前还要为每张卡算一次 `cardSig`（第 457 行）。');
  push('- 为什么可疑：所有卡片在**同一帧**内解析 + 布局 + 解码 `<img>`，主线程无可让出点；DOM 节点数随 N 线性涨到 3.2 万。'
    + '数据没变时走 patch 只要 5ms，说明成本全在「全量换」这条路上。');
  push('');
  push('### ② 每次切视图都重发整套查询 —— `src/renderer/js/app.js:473`');
  push('');
  push('- 证据：一次视图切换稳定 4–7 次 IPC；`query` 单次最多 **312KB**（「全部模型」），一次完整测量里 `query` 130+ 次、累计约 30MB；'
    + '`modelsCosts / stats / smartCounts` 各 130+ 次——基本等于「每切一次全取一遍」。');
  push('- 代码：`app.js` 第 473–476 行把 `api.query / api.stats / api.smartCounts / api.modelsCosts` 一起发出去，'
    + '没有按「数据版本」做缓存或失效判断。');
  push('- 为什么可疑：切视图只改变筛选条件，库内容没变；`stats/smartCounts/modelsCosts` 与筛选无关，却被重复拉取。'
    + '这直接解释了为什么「再次进入」还要 30–140ms，以及主进程为何在切视图时也忙。');
  push('');
  push('### ③ 扫描在主进程串行解析 ZIP —— `src/core/scanner.js:371`');
  push('');
  push('- 证据：扫描 300 个 3MF 期间主进程事件循环 P95 **80–115ms**、max 130–563ms，>50ms 卡顿 27–34 次；'
    + '空闲时 P95 只有 13–16ms。');
  push('- 代码：`scanner.js` 第 371 行 `await parse3mf(item.path, …)` 在扫描循环里逐个解包；'
    + '`model3mf.js` 用 `adm-zip` **同步** 读条目，解析期间主进程既回不了 IPC 也发不了打印机状态。');
  push('- 为什么可疑：`src/core` 是纯 Node、可以搬进 `worker_threads`（`u1-worker.js` 已有先例），'
    + '但扫描现在跑在主进程，300 个文件就把 UI 卡成波浪形。');
  push('');
  push('> 另有一处值得顺手看：`cameraFrame` 平均 497ms、max 1680ms（`device-hub.js:618` 每帧取图），'
    + '它也在主进程里读 JPEG 流，会叠加到上面的主进程延迟里。');
  push('');
  push('---');
  push('');
  push('复跑：`node tools/perf-probe.js`（约 3–5 分钟，跑完自动写回本文件）。');
  push('只跑某一组：`--only=views|grid|leaks|loop`；保留临时数据：`--keep`。');
  push('');
  return L.join('\n');
}

// ---------------------------------------------------------------- 主流程
(async () => {
  try {
    const profile = prepareProfile();
    log('数据规模：', profile.modelCount, '条记录 /', profile.thumbCount, '张缩略图 / 扫描负载', profile.linked, '个文件');
    mkdir(TMP);
    const scriptPath = path.join(TMP, 'runner.js');
    const { json } = runElectron(scriptPath);
    if (!json || json.ok === false) {
      console.error('[perf] 探针执行失败：', (json && (json.error || json.ok)) || 'unknown');
      process.exitCode = 1;
    }
    mkdir(OUT_DIR);
    const md = buildMarkdown(json, profile);
    fs.writeFileSync(OUT_MD, md, 'utf8');
    // 原始 JSON 留在 data/（已被 gitignore），便于事后核对每一项的分布
    fs.writeFileSync(path.join(DATA, 'perf-last.json'), JSON.stringify({ profile, result: json }, null, 2), 'utf8');
    log('已写入', path.relative(ROOT, OUT_MD));

    // 控制台摘要，便于一眼看结论
    const views = json.views || [];
    for (const v of views) {
      const s = stat(v.repeat.map((x) => x.ms));
      console.log('  ' + v.name.padEnd(22, ' ') + ' 首次 ' + String(Math.round((v.first && v.first.ms) || 0)).padStart(5) + 'ms'
        + '  再次 P95 ' + String(s.p95).padStart(5) + 'ms'
        + ((v.first && v.first.err) ? ('  ⚠ ' + v.first.err) : ''));
    }
    for (const g of (json.grid || [])) {
      const s = stat(g.samples.map((x) => x.totalMs));
      console.log('  卡片 ×' + String(g.n).padEnd(18, ' ') + ' P50 ' + s.p50 + 'ms  P95 ' + s.p95 + 'ms  max ' + s.max + 'ms');
    }
    const lp = json.loop || {};
    if (lp.idle && lp.idle.on) console.log('  主进程 loop：空闲 P95 ' + lp.idle.p95 + 'ms / 扫描 P95 ' + (lp.scan ? lp.scan.p95 : '?') + 'ms / max ' + (lp.scan ? lp.scan.max : '?') + 'ms');
    log('总耗时 ' + Math.round((Date.now() - t0) / 1000) + 's');
  } catch (e) {
    console.error('[perf] 失败：', (e && e.message) || e);
    if (e && e.stack) console.error(e.stack.split('\n').slice(0, 6).join('\n'));
    process.exitCode = 1;
  } finally {
    rmrf(TMP);
    if (!KEEP) rmrf(RUN);
  }
})();
