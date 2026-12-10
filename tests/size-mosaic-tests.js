'use strict';
/**
 * 42 · 卡片大小拼贴（Beta）分档算法单测（纯 Node，无需 Electron / 无需显示）。
 *
 * 被测文件是渲染层 ESM（src/renderer/js/components/size-mosaic.js），
 * 而 package.json 是 commonjs，直接 require 会报 `Unexpected token 'export'`。
 * 这里把 export 关键字剥掉后用 new Function 执行，拿到同一份实现。
 *
 * 运行：node tests/size-mosaic-tests.js
 */
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '../src/renderer/js/components/size-mosaic.js');

function loadEsm(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const names = [];
  let code = raw.replace(/export\s+default\s+/g, '');
  code = code.replace(/export\s+(const|let|var|function|class)\s+([A-Za-z0-9_$]+)/g, (m, kw, name) => {
    names.push(name);
    return kw + ' ' + name;
  });
  code = code.replace(/export\s*\{([^}]*)\}/g, (m, inner) => {
    String(inner).split(',').map((s) => s.trim()).filter(Boolean)
      .forEach((n) => names.push(n.split(/\s+as\s+/).pop()));
    return '';
  });
  if (!names.length) throw new Error('没有从 ' + file + ' 里解析出任何导出');
  // eslint-disable-next-line no-new-func
  return new Function(code + '\nreturn { ' + names.join(', ') + ' };')();
}

const M = loadEsm(SRC);

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (err) {
    failures.push({ name, error: err });
    console.log('  FAIL ' + name + ' :: ' + err.message);
  }
}
function ok(v, msg) { if (!v) throw new Error(msg || '断言失败'); }
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + '：' + JSON.stringify(a) + ' !== ' + JSON.stringify(b));
}
function countBy(map, tier) {
  let n = 0;
  for (const v of map.values()) if (v.tier === tier) n++;
  return n;
}
/** 确定性伪随机（LCG），避免 Math.random 让测试偶发失败 */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function lognormal(n, seed) {
  const rnd = lcg(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    // Box-Muller
    const u1 = Math.max(1e-9, rnd());
    const u2 = rnd();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    out.push({ id: 'm' + String(i).padStart(4, '0'), size: Math.round(Math.pow(10, 6.5 + z * 0.6)) });
  }
  return out;
}

console.log('\n[1] 兜底：太少 / 太大一样都不拼贴');
test('空数组', () => {
  const m = M.computeMosaic([]);
  eq(m.size, 0, '空数组应返回空 Map');
});
test('1 条 / 7 条全部归 s', () => {
  for (const n of [1, 7]) {
    const items = lognormal(n, 7);
    const m = M.computeMosaic(items);
    eq(m.size, n, '条数 ' + n);
    eq(countBy(m, 's'), n, '条数 ' + n + ' 应全部为 s');
  }
});
test('8 条是下限边界（刚好不兜底）', () => {
  const items = [];
  for (let i = 0; i < 8; i++) items.push({ id: 'm' + i, size: 1024 * 1024 * (i + 1) });
  const m = M.computeMosaic(items);
  eq(m.size, 8);
  ok(M.distributionOf(items).fallback === false, '8 条且大小差异足够时不应兜底');
});
test('全库大小相同（max/min < 1.5）→ 兜底', () => {
  const items = [];
  for (let i = 0; i < 50; i++) items.push({ id: 'm' + i, size: 5 * 1024 * 1024 });
  ok(M.distributionOf(items).fallback === true, '大小完全相同应兜底');
  eq(countBy(M.computeMosaic(items), 's'), 50);
});
test('大小差异太小（1.2 倍）→ 兜底', () => {
  const items = [];
  for (let i = 0; i < 50; i++) items.push({ id: 'm' + i, size: Math.round(1024 * 1024 * (1 + (i % 5) * 0.05)) });
  ok(M.distributionOf(items).fallback === true, 'max/min=1.2 应兜底');
});

console.log('\n[2] 四档分布与配额');
test('1000 条对数正态：四档都有，xl ≤ 6，l ≤ 30%', () => {
  const items = lognormal(1000, 42);
  const m = M.computeMosaic(items);
  eq(m.size, 1000, '条数');
  for (const t of ['s', 'm', 'l', 'xl']) ok(countBy(m, t) > 0, '缺少档位 ' + t);
  ok(countBy(m, 'xl') <= M.XL_MAX, 'xl 超配额：' + countBy(m, 'xl'));
  ok(countBy(m, 'l') <= Math.floor(1000 * M.L_MAX_RATIO), 'l 超配额：' + countBy(m, 'l'));
  console.log('      分布：s=' + countBy(m, 's') + ' m=' + countBy(m, 'm') +
    ' l=' + countBy(m, 'l') + ' xl=' + countBy(m, 'xl'));
});
test('超额降档：50 个超大文件只留 6 张 xl，其余降为 l', () => {
  const items = [];
  for (let i = 0; i < 950; i++) items.push({ id: 'small' + i, size: 1024 * 1024 });
  for (let i = 0; i < 50; i++) items.push({ id: 'huge' + i, size: 900 * 1024 * 1024 });
  const m = M.computeMosaic(items);
  eq(countBy(m, 'xl'), M.XL_MAX, 'xl 应被压到 ' + M.XL_MAX);
  ok(countBy(m, 'l') >= 44, '被降档的应落到 l，实际 l=' + countBy(m, 'l'));
});
test('同值扎堆导致 l 超配额时也要降档', () => {
  // 40% 的文件大小完全相同，且正好落在 P80 上 → 都会被判成 l，必须被压到 30% 以内
  const items = [];
  for (let i = 0; i < 600; i++) items.push({ id: 'a' + i, size: i < 240 ? 8 * 1024 * 1024 : 1024 * 1024 });
  const m = M.computeMosaic(items);
  ok(countBy(m, 'l') <= Math.floor(items.length * M.L_MAX_RATIO), 'l 超配额：' + countBy(m, 'l'));
});
test('跨度表与档位对应', () => {
  const items = lognormal(200, 9);
  const m = M.computeMosaic(items);
  for (const [id, e] of m) {
    const key = e.tier === 'm' ? ('m-' + e.shape) : e.tier;
    const span = M.SPANS[key];
    ok(span, '未知跨度 key=' + key + '（id=' + id + '）');
    eq(e.col, span.col, 'col ' + key);
    eq(e.row, span.row, 'row ' + key);
  }
});

console.log('\n[3] 确定性');
test('打乱顺序两次调用，档位完全一致', () => {
  const items = lognormal(300, 1234);
  const a = M.computeMosaic(items);
  const shuffled = items.slice();
  const rnd = lcg(99);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = shuffled[i]; shuffled[i] = shuffled[j]; shuffled[j] = t;
  }
  const b = M.computeMosaic(shuffled);
  eq(b.size, a.size);
  for (const [id, ea] of a) {
    const eb = b.get(id);
    ok(eb, '打乱后丢了 ' + id);
    eq(eb.tier, ea.tier, 'tier ' + id);
    eq(eb.shape, ea.shape, 'shape ' + id);
  }
});
test('同一 id 的 m 档形状与数组无关', () => {
  const id = 'stable-id-42';
  const shapeOf = (items) => M.computeMosaic(items).get(id).shape;
  const a = shapeOf([{ id, size: 5e6 }, { id: 'x1', size: 1e6 }, { id: 'x2', size: 2e7 },
    { id: 'x3', size: 3e6 }, { id: 'x4', size: 9e6 }, { id: 'x5', size: 4e7 },
    { id: 'x6', size: 7e6 }, { id: 'x7', size: 1.2e7 }]);
  const b = shapeOf([{ id: 'y1', size: 1e6 }, { id, size: 5e6 }, { id: 'y2', size: 2e7 },
    { id: 'y3', size: 3e6 }, { id: 'y4', size: 9e6 }, { id: 'y5', size: 4e7 },
    { id: 'y6', size: 7e6 }, { id: 'y7', size: 1.2e7 }]);
  eq(a, b, '同一 id 形状应稳定');
  ok(['wide', 'tall', 'square'].indexOf(a) >= 0, '形状只能是 wide / tall / square，实际 ' + a);
});
test('m 档形状由 id 的哈希奇偶决定', () => {
  const items = [];
  for (let i = 0; i < 40; i++) items.push({ id: 'id' + i, size: 1024 * 1024 * (i + 1) });
  const m = M.computeMosaic(items);
  let checked = 0;
  for (const [id, e] of m) {
    if (e.tier !== 'm') continue;
    checked++;
    eq(e.shape, (M.hashId(id) % 2 === 0) ? 'wide' : 'tall', id + ' 形状应与哈希奇偶一致');
  }
  ok(checked > 0, '这个分布里应该有 m 档');
});
test('hashId 稳定且为非负整数', () => {
  const h1 = M.hashId('abc');
  const h2 = M.hashId('abc');
  eq(h1, h2);
  ok(Number.isInteger(h1) && h1 >= 0, 'hashId 应为非负整数');
  ok(M.hashId('abd') !== h1, '不同 id 应有不同哈希（大概率）');
});

console.log('\n[4] 脏数据');
test('size 为 0 / undefined / NaN / 负数 / 字符串 → 归 s 且不抛错', () => {
  const items = [
    { id: 'zero', size: 0 },
    { id: 'undef', size: undefined },
    { id: 'nan', size: NaN },
    { id: 'neg', size: -1024 },
    { id: 'str', size: 'abc' },
    { id: 'null', size: null },
    { id: 'ok1', size: 2 * 1024 * 1024 },
    { id: 'ok2', size: 40 * 1024 * 1024 },
    { id: 'ok3', size: 3 * 1024 * 1024 },
    { id: 'ok4', size: 8 * 1024 * 1024 },
  ];
  const m = M.computeMosaic(items);
  for (const id of ['zero', 'undef', 'nan', 'neg', 'str', 'null']) {
    eq(m.get(id).tier, 's', id + ' 应归 s');
  }
});
test('items 里混进 null / 缺 id 不会抛错', () => {
  const items = [{ id: 'a', size: 1e6 }, null, { size: 2e6 }, { id: 'b', size: 3e7 }];
  const m = M.computeMosaic(items);
  ok(m.has('a') && m.has('b'), '有 id 的必须保留');
  eq(m.size, 2, '无 id / null 的应被丢弃');
});
test('tierOf 对未知分布一律返回 s', () => {
  eq(M.tierOf(123456, null), 's');
  eq(M.tierOf(123456, { fallback: true }), 's');
  eq(M.tierOf(0, { p50: 1, p80: 2, p95: 3, fallback: false }), 's');
});

console.log('\n[5] 开关白名单');
test('mosaicEnabled：默认关闭', () => {
  eq(M.mosaicEnabled({ settings: { ui: {} }, view: 'grid', contentMode: 'normal' }), false);
  eq(M.mosaicEnabled(null), false);
});
test('mosaicEnabled：打开 + 网格 + 模型库才为真', () => {
  const base = { settings: { ui: { sizeMosaic: true } }, view: 'grid', contentMode: 'normal' };
  eq(M.mosaicEnabled(base), true);
  eq(M.mosaicEnabled({ ...base, view: 'list' }), false, '列表视图不启用');
  eq(M.mosaicEnabled({ ...base, contentMode: 'sliced' }), false, '切片视图不启用');
  eq(M.mosaicEnabled({ ...base, contentMode: 'duplicates' }), false, '特殊视图不启用');
  eq(M.mosaicEnabled({ ...base, contentMode: 'receipts' }), false, '回执视图不启用');
});
test('mosaicFlyEnabled：主开关关闭时永远 false', () => {
  eq(M.mosaicFlyEnabled({ settings: { ui: { sizeMosaic: false, sizeMosaicFly: true } }, view: 'grid', contentMode: 'normal' }), false);
  eq(M.mosaicFlyEnabled({ settings: { ui: { sizeMosaic: true, sizeMosaicFly: true } }, view: 'grid', contentMode: 'normal' }), true);
  eq(M.mosaicFlyEnabled({ settings: { ui: { sizeMosaic: true, sizeMosaicFly: false } }, view: 'grid', contentMode: 'normal' }), false);
  eq(M.mosaicFlyEnabled({ settings: { ui: { sizeMosaic: true } }, view: 'grid', contentMode: 'normal' }), true, '未设置时默认播');
});
test('flyEnabled（46）：独立于拼贴主开关，只看飞入开关', () => {
  eq(M.flyEnabled({ settings: { ui: { sizeMosaic: false, sizeMosaicFly: true } }, view: 'grid', contentMode: 'normal' }), true, '拼贴关掉也播');
  eq(M.flyEnabled({ settings: { ui: { sizeMosaic: false, sizeMosaicFly: false } }, view: 'grid', contentMode: 'normal' }), false, '飞入开关关掉不播');
  eq(M.flyEnabled({ settings: { ui: { sizeMosaic: false } }, view: 'grid', contentMode: 'normal' }), true, '未设置时默认播');
  eq(M.flyEnabled({ settings: { ui: { sizeMosaic: true, sizeMosaicFly: true } }, view: 'list', contentMode: 'normal' }), true, '列表视图也播');
  eq(M.flyEnabled({ settings: { ui: { sizeMosaic: true, sizeMosaicFly: true } }, view: 'grid', contentMode: 'sliced' }), true, '切片视图也播');
  eq(M.flyEnabled(null), false, '没有状态对象时保守返回 false');
});
test('mosaicRowHeight 跟随卡片尺寸且有上下限', () => {
  eq(M.mosaicRowHeight(220), 110);
  eq(M.mosaicRowHeight(140), 70);
  eq(M.mosaicRowHeight(340), 170);
  eq(M.mosaicRowHeight(0), 110, '非法值按 220 算');
  ok(M.mosaicRowHeight(1000) <= 200, '上限 200');
  ok(M.mosaicRowHeight(10) >= 60, '下限 60');
});
test('plates 分档：按分盘数分四档，全单盘自动回退到按大小', () => {
  const multi = [
    { id: 'p1', size: 1e6, meta: { plateCount: 1 } },
    { id: 'p2', size: 1e6, meta: { plateCount: 1 } },
    { id: 'p3', size: 1e6, meta: { plateCount: 1 } },
    { id: 'p4', size: 1e6, meta: { plateCount: 1 } },
    { id: 'p5', size: 1e6, meta: { plateCount: 2 } },
    { id: 'p6', size: 1e6, meta: { plateCount: 2 } },
    { id: 'p7', size: 1e6, meta: { plateCount: 3 } },
    { id: 'p8', size: 1e6, meta: { plateCount: 6 } },
  ];
  const m = M.computeMosaic(multi, { metric: 'plates' });
  eq(m.get('p1').tier, 's');
  eq(m.get('p5').tier, 'm');
  eq(m.get('p7').tier, 'l');
  eq(m.get('p8').tier, 'xl');
  // 全单盘时自动回退到按文件大小分档
  const singleOnly = [];
  for (let i = 0; i < 12; i++) singleOnly.push({ id: 's' + i, size: 1e6 * (i + 1), meta: { plateCount: 1 } });
  const fallbackDist = M.distributionOf(singleOnly, { metric: 'plates' });
  eq(fallbackDist.metric, 'size', '全单盘应回退到 size');
  eq(M.mosaicMetricOf({ settings: { ui: { sizeMosaicMetric: 'plates' } } }), 'plates');
  eq(M.mosaicMetricOf({ settings: { ui: {} } }), 'size');
});

console.log('\n' + '='.repeat(60));
console.log('卡片大小拼贴分档：' + passed + ' 通过 / ' + failures.length + ' 失败');
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f.name + ' :: ' + f.error.message);
  process.exitCode = 1;
}
