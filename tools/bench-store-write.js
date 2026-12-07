'use strict';
/**
 * 37 号计划书阶段 C：library.json 同步写盘耗时采样。
 *
 * 目的：Store._atomicWrite 是同步 JSON.stringify + writeFileSync + rename，
 * 跑在主进程；模型越多，单次保存阻塞越久。先量清楚，再决定要不要异步化。
 *
 * 采样内容（每种规模）：
 *   - 一次 updateLibrary 的墙钟耗时（含 stringify + 落盘 + rename）
 *   - 落盘文件大小
 *   - 写盘期间事件循环被阻塞的最长时间（用 10ms 定时器漂移近似）
 *
 * 用法：node tools/bench-store-write.js [规模,逗号分隔，默认 188,1000,5000]
 * 输出：控制台表格 + JSON（机读）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { Store } = require('../src/core/store');

function makeModel(i) {
  return {
    id: 'bench-' + String(i).padStart(5, '0'),
    name: '测试模型 ' + i + ' · 一个长度接近真实的中文标题',
    path: 'D:\\3D打印\\模型库\\' + i + '\\model-' + i + '.3mf',
    folder: 'D:\\3D打印\\模型库\\' + i,
    size: 1024 * 1024 * (3 + (i % 40)),
    mtime: 1760000000000 + i * 1000,
    addedAt: 1760000000000 + i * 1000,
    updatedAt: 1760000000000 + i * 1000,
    tags: i % 3 === 0 ? ['摆件', '已验证'] : ['待打印'],
    categories: i % 4 === 0 ? ['家居'] : [],
    favorite: i % 7 === 0,
    hidden: false,
    note: i % 5 === 0 ? '这个模型需要 0.2mm 层高，打印前检查支撑。' : '',
    source: i % 6 === 0
      ? { site: 'makerworld', url: 'https://makerworld.com.cn/zh/models/' + i, title: '来源 ' + i }
      : null,
    thumb: 'thumbs/' + i + '.png',
    stats: { files: 1, plates: 1 + (i % 4) },
    print: { status: i % 9 === 0 ? 'printed' : 'unprinted', count: i % 3 },
    cost: { grams: 20 + (i % 200), minutes: 60 + (i % 400) },
  };
}

function buildLibrary(n) {
  const models = {};
  for (let i = 0; i < n; i++) models['bench-' + String(i).padStart(5, '0')] = makeModel(i);
  return {
    schemaVersion: 1,
    updatedAt: 1760000000000,
    models,
    categories: [{ id: 'c1', name: '家居' }, { id: 'c2', name: '玩具' }],
    tags: ['摆件', '已验证', '待打印'],
    savedViews: [{ id: 'v1', name: '未打印', query: { status: 'unprinted' } }],
    scanMeta: {},
  };
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return sorted[i];
}

async function measure(n, rounds = 12) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-bench-' + n + '-'));
  const store = new Store({ dataDir: dir });
  fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  store._atomicWrite(path.join(dir, 'library.json'), buildLibrary(n));
  await store.init();

  // 事件循环漂移采样：5ms 心跳，记录最大间隔。同步写会整段占住主线程，
  // 心跳被推迟多久 ≈ 这次写盘把 UI 卡住多久（不要人为 sleep，否则测到的是 sleep）。
  let last = performance.now();
  let maxGap = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 5);

  const times = [];
  const direct = [];
  const libFile = path.join(dir, 'library.json');
  for (let r = 0; r < rounds; r++) {
    // 每次都改一个字段，保证真的序列化 + 落盘（不被任何缓存短路）
    const t0 = performance.now();
    await store.updateLibrary((lib) => { lib.updatedAt = 1760000000000 + r; }, 'bench');
    times.push(performance.now() - t0);
  }
  // 纯同步写：这一段就是主线程真正被占住的时间（不含队列调度）
  for (let r = 0; r < rounds; r++) {
    const lib = store.getLibrary();
    lib.updatedAt = 1760000001000 + r;
    const t0 = performance.now();
    store._atomicWrite(libFile, lib);
    direct.push(performance.now() - t0);
  }
  clearInterval(tick);

  const sorted = times.slice().sort((a, b) => a - b);
  const sortedDirect = direct.slice().sort((a, b) => a - b);
  const file = libFile;
  const out = {
    models: n,
    rounds,
    fileBytes: fs.statSync(file).size,
    p50: +pct(sorted, 0.5).toFixed(1),
    p95: +pct(sorted, 0.95).toFixed(1),
    max: +sorted[sorted.length - 1].toFixed(1),
    avg: +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(1),
    writeP50: +pct(sortedDirect, 0.5).toFixed(1),
    writeP95: +pct(sortedDirect, 0.95).toFixed(1),
    writeMax: +sortedDirect[sortedDirect.length - 1].toFixed(1),
    maxEventLoopGap: +maxGap.toFixed(1),
  };
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  return out;
}

(async () => {
  const arg = process.argv[2] || '188,1000,5000';
  const sizes = String(arg).split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0);
  const rows = [];
  console.log('规模\t文件大小\t平均\tp50\tp95\t最大\t纯写p50\t纯写p95\t事件循环最大阻塞');
  for (const n of sizes) {
    const r = await measure(n);
    rows.push(r);
    console.log(
      r.models + '\t'
      + (r.fileBytes / 1024 / 1024).toFixed(2) + 'MB\t'
      + r.avg + 'ms\t' + r.p50 + 'ms\t' + r.p95 + 'ms\t' + r.max + 'ms\t'
      + r.writeP50 + 'ms\t' + r.writeP95 + 'ms\t'
      + r.maxEventLoopGap + 'ms'
    );
  }
  console.log('\nJSON=' + JSON.stringify(rows));
})();
