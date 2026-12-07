'use strict';
/**
 * 1.2.9 加固回归（对应 docs/37 计划书 DATA-01 / SEC-01 / 阶段 B 输入校验）。
 * 纯 Node、全离线，所有文件写在系统临时目录，绝不触碰真实库。
 *   node tests/hardening-129-tests.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const Store = require('../src/core/store');
const { safeWebUrl, trustedSourceUrl, sanitizeRecordSources } = require('../src/core/safe-url');
const { resolveRecordSource } = require('../src/core/source-urls');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}
function section(t) { console.log('\n[' + t + ']'); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'printshelf-hard129-'));

function freshDir(name) {
  const d = path.join(tmp, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// ============================================================ 1. DATA-01 设置损坏留底
async function testSettingsRecovery() {
  section('1. DATA-01 设置文件损坏先留底');

  // 1.1 JSON 语法损坏
  {
    const dir = freshDir('syntax');
    const file = path.join(dir, 'settings.json');
    const broken = '{ "ui": { "theme": "dark" ';
    fs.writeFileSync(file, broken, 'utf8');
    const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
    await store.init();
    const rec = store.recovery || {};
    ok('损坏设置被识别', rec.kind === 'settings-corrupt' && rec.scope === 'settings', JSON.stringify(rec));
    ok('留底文件存在且逐字节一致', !!rec.backup && fs.existsSync(rec.backup)
      && fs.readFileSync(rec.backup, 'utf8') === broken);
    ok('留底名带毫秒', /\.corrupt-\d{8}-\d{6}-\d{3}$/.test(String(rec.backup)));
    ok('恢复后可正常读设置', !!store.getSettings().ui);
    const now = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok('settings.json 已重建为默认配置', !!now.ui && now.ui.theme !== undefined);
  }

  // 1.2 根节点是数组 / 字符串
  for (const [tag, raw] of [['array', '[1,2,3]'], ['string', '"not-an-object"'], ['null', 'null']]) {
    const dir = freshDir('root-' + tag);
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, raw, 'utf8');
    const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
    await store.init();
    const rec = store.recovery || {};
    ok('根节点为 ' + tag + ' 也留底', rec.kind === 'settings-corrupt'
      && fs.readFileSync(rec.backup, 'utf8') === raw);
  }

  // 1.3 文件不可读：不写任何东西，直接报错
  {
    const dir = freshDir('unreadable');
    const file = path.join(dir, 'settings.json');
    fs.mkdirSync(file); // 目录 → readFileSync 抛 EISDIR
    const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
    let threw = false;
    try { await store.init(); } catch (e) { threw = /无法读取/.test(e.message); }
    ok('不可读时停止启动并给中文原因', threw);
    ok('不可读时不产生默认配置', fs.statSync(file).isDirectory());
  }

  // 1.4 留底失败：旧文件必须原样保留
  {
    const dir = freshDir('copyfail');
    const file = path.join(dir, 'settings.json');
    const broken = '{ broken ';
    fs.writeFileSync(file, broken, 'utf8');
    const realCopy = fs.copyFileSync;
    fs.copyFileSync = () => { const e = new Error('disk full'); e.code = 'ENOSPC'; throw e; };
    let threw = false;
    let msg = '';
    try {
      const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
      await store.init();
    } catch (e) { threw = true; msg = e.message; }
    fs.copyFileSync = realCopy;
    ok('留底失败时中止启动', threw && /无法另存备份/.test(msg), msg);
    ok('留底失败后原文件不变', fs.readFileSync(file, 'utf8') === broken);
  }

  // 1.5 首次安装不留底、不提示
  {
    const dir = freshDir('fresh');
    const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
    await store.init();
    ok('首次安装没有恢复提示', !store.recovery);
    ok('首次安装写出默认设置', fs.existsSync(path.join(dir, 'settings.json')));
  }
}

// ============================================================ 2. SEC-01 外链白名单
async function testSafeUrls() {
  section('2. SEC-01 外链协议与平台白名单');

  const bad = [
    'file:///C:/Windows/win.ini',
    'FILE:///c:/windows/win.ini',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'ftp://example.com/a',
    'ms-settings:',
    '\\\\server\\share\\x.exe',
    'https://',
    'http://localhost:8080/a',
    'http://127.0.0.1/a',
    'http://192.168.1.2/a',
    'http://169.254.169.254/latest/meta-data',
    'https://user:pass@example.com/a',
    'https://' + 'a'.repeat(2100) + '.com/',
  ];
  for (const u of bad) ok('拒绝 ' + u.slice(0, 48), safeWebUrl(u) === null);
  ok('接受普通 https 网页', safeWebUrl('https://example.com/a?b=1') === 'https://example.com/a?b=1');
  ok('接受 http', safeWebUrl('http://example.com/') === 'http://example.com/');

  const goodSources = [
    'https://makerworld.com/en/models/123456',
    'https://makerworld.com.cn/zh/models/123456-x',
    'https://www.printables.com/model/123456-name',
    'https://www.thingiverse.com/thing:123456',
    'https://cults3d.com/en/3d-model/art/x',
    'https://www.myminifactory.com/object/123456',
    'https://thangs.com/model/123456',
  ];
  for (const u of goodSources) ok('作品页放行 ' + u, trustedSourceUrl(u) === u);

  const badSources = [
    'https://makerworld.com/en/user/123',
    'https://makerworld.com.evil.com/en/models/123',
    'https://evil.com/https://makerworld.com/en/models/1',
    'https://printables.com.evil.com/model/1',
    'https://example.com/model/1',
    'file:///C:/Windows/win.ini',
  ];
  for (const u of badSources) ok('非作品页拦截 ' + u.slice(0, 52), trustedSourceUrl(u) === null);

  // 2.1 记录字段清理
  const rec = {
    id: 'm1', path: 'x.3mf',
    sourceUrl: 'file:///C:/Windows/win.ini', sourceUrlAuto: true,
    sourceUrls: { cn: 'file:///C:/Windows/win.ini', global: 'https://makerworld.com/en/models/9' },
  };
  const r = sanitizeRecordSources(rec);
  ok('坏 sourceUrl 被清空', rec.sourceUrl === '' && rec.sourceUrlAuto === false);
  ok('坏 sourceUrls.cn 被删、好链接保留', rec.sourceUrls && !rec.sourceUrls.cn
    && rec.sourceUrls.global === 'https://makerworld.com/en/models/9');
  ok('清理结果可观察', r.changed === true && r.dropped.length === 2, JSON.stringify(r.dropped));

  // 2.2 用户手填的非平台网页仍可保留（来源语义是网页，但非自动来源）
  const manual = { id: 'm2', path: 'y.3mf', sourceUrl: 'https://example.com/my-model', sourceUrlAuto: false };
  sanitizeRecordSources(manual);
  ok('手填网页不被误删', manual.sourceUrl === 'https://example.com/my-model');

  // 2.3 导入时清洗不可信来源
  const dir = freshDir('import');
  const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
  await store.init();
  const src = path.join(dir, 'incoming.json');
  fs.writeFileSync(src, JSON.stringify({
    models: {
      bad: {
        id: 'bad', path: 'D:/models/bad.3mf', name: 'bad',
        sourceUrl: 'javascript:alert(1)', sourceUrlAuto: true,
        sourceUrls: { cn: 'file:///C:/Windows/win.ini', global: 'data:text/html,x' },
      },
    },
    categories: [], tags: [], savedViews: [], scanMeta: {},
  }), 'utf8');
  const ir = await store.importFrom(src, { merge: true });
  const saved = store.getLibrary().models.bad;
  ok('导入成功但来源被清洗', ir.imported === 1 && saved.sourceUrl === ''
    && !saved.sourceUrls, JSON.stringify(saved.sourceUrls));
  ok('返回清洗数量', ir.droppedSources >= 3, String(ir.droppedSources));

  // 2.4 打开前重新校验：旧数据里的坏链接不会传给系统
  const badRec = {
    id: 'legacy', path: 'z.3mf', sourceUrlAuto: true,
    sourceUrls: { cn: 'file:///C:/Windows/win.ini' },
    sourceUrl: 'file:///C:/Windows/win.ini',
  };
  const rr = await resolveRecordSource(null, badRec, 'cn');
  ok('resolveRecordSource 不返回 file 链接', rr.url === null, String(rr.url));

  const goodRec = { id: 'ok1', path: 'ok.3mf', sourceUrlAuto: true, sourceUrl: 'https://makerworld.com/en/models/42' };
  const rr2 = await resolveRecordSource(null, goodRec, 'global');
  ok('合法作品页正常返回', rr2.url === 'https://makerworld.com/en/models/42', String(rr2.url));
}

// ============================================================ 3. 阶段 B 导入边界
async function testImportBoundaries() {
  section('3. 阶段 B 导入记录边界');

  const dir = freshDir('schema');
  const store = new Store({ dataDir: dir, systemLocale: 'zh-CN' });
  await store.init();

  const cases = [
    ['path 非字符串', { id: 'a', path: 123 }],
    ['path 空白', { id: 'b', path: '   ' }],
    ['记录是数组', []],
    ['记录是 null', null],
  ];
  for (const [name, rec] of cases) {
    const src = path.join(dir, 'bad-' + Math.random().toString(36).slice(2) + '.json');
    fs.writeFileSync(src, JSON.stringify({
      models: { x: rec }, categories: [], tags: [], savedViews: [], scanMeta: {},
    }), 'utf8');
    let threw = false;
    try { await store.importFrom(src, { merge: true }); } catch (e) { threw = /无效记录/.test(e.message); }
    ok('拒绝 ' + name, threw);
  }

  // 超长字段直接拦（防止一条记录把库撑爆）
  const huge = path.join(dir, 'huge.json');
  fs.writeFileSync(huge, JSON.stringify({
    models: { h: { id: 'h', path: 'D:/x/a.3mf', name: 'n'.repeat(5000) } },
    categories: [], tags: [], savedViews: [], scanMeta: {},
  }), 'utf8');
  let hugeThrew = false;
  try { await store.importFrom(huge, { merge: true }); } catch (e) { hugeThrew = /过长/.test(e.message); }
  ok('拒绝超长字段', hugeThrew);

  // 温度边界：渲染层的 min/max 不能当唯一防线，core 必须再拦一次
  const PrinterService = require('../src/core/printers');
  const settings = { printers: [{ id: 'p1', kind: 'snapmaker', ip: '192.0.2.10', port: 7125, enabled: true }] };
  const fakeStore = { getSettings: () => settings, updateSettings: async (p) => Object.assign(settings, p) };
  const printers = new PrinterService({ store: fakeStore });
  const expectThrow = async (name, args, re) => {
    let msg = '';
    try { await printers.setTemp('p1', args); } catch (e) { msg = e.message; }
    ok(name, !!msg && re.test(msg), msg);
  };
  await expectThrow('喷嘴温度上限被拦', { nozzle: 999 }, /安全范围/);
  await expectThrow('热床温度上限被拦', { bed: 999 }, /安全范围/);
  await expectThrow('负温度被拦', { bed: -5 }, /负数/);
  await expectThrow('非数字温度被拦', { nozzle: 'abc' }, /必须是数字/);
  await expectThrow('空温度被拦', {}, /没有要设置的温度/);
}

// ============================================================ 4. 库存流水损坏留底
async function testStockRecovery() {
  section('4. 库存流水 stock-log.json 损坏留底（37 号阶段 B 一致性）');
  const { Stock } = require('../src/core/stock');
  const fakeFilaments = { list: () => [], get: () => null, update: async () => ({}) };

  // 4.1 JSON 语法损坏：留底后继续用空流水启动
  {
    const dir = freshDir('stock-syntax');
    const file = path.join(dir, 'stock-log.json');
    const broken = '{"version":1,"items":[';
    fs.writeFileSync(file, broken, 'utf8');
    const s = new Stock({ filaments: fakeFilaments, file });
    ok('库存流水损坏被识别', !!(s.recovery && s.recovery.kind === 'corrupt'), JSON.stringify(s.recovery));
    ok('库存流水留底逐字节一致', !!s.recovery.backup && fs.existsSync(s.recovery.backup)
      && fs.readFileSync(s.recovery.backup, 'utf8') === broken);
    ok('留底名带毫秒', /\.corrupt-\d{8}-\d{6}-\d{3}$/.test(String(s.recovery.backup)));
    s.data.items.push({ id: 'x', at: Date.now() });
    await s._flush();
    ok('留底后可以继续写新流水', JSON.parse(fs.readFileSync(file, 'utf8')).items.length === 1);
  }

  // 4.2 根结构错误（items 不是数组）同样留底
  {
    const dir = freshDir('stock-structure');
    const file = path.join(dir, 'stock-log.json');
    const broken = '{"version":1,"items":{"a":1}}';
    fs.writeFileSync(file, broken, 'utf8');
    const s = new Stock({ filaments: fakeFilaments, file });
    ok('结构错误标记 invalid-structure', !!(s.recovery && s.recovery.kind === 'invalid-structure'),
      JSON.stringify(s.recovery));
    ok('结构错误也保留原字节', fs.readFileSync(s.recovery.backup, 'utf8') === broken);
  }

  // 4.3 留底失败：绝不覆盖原文件，写入被拒绝
  {
    const dir = freshDir('stock-copyfail');
    const file = path.join(dir, 'stock-log.json');
    const broken = '{ broken ';
    fs.writeFileSync(file, broken, 'utf8');
    const realCopy = fs.copyFileSync;
    fs.copyFileSync = () => { const e = new Error('disk full'); e.code = 'ENOSPC'; throw e; };
    let s;
    try { s = new Stock({ filaments: fakeFilaments, file }); }
    finally { fs.copyFileSync = realCopy; }
    ok('留底失败标记 blocked', s._blocked === true && !(s.recovery && s.recovery.backup),
      JSON.stringify(s.recovery));
    let msg = '';
    try { await s._flush(); } catch (e) { msg = e.message; }
    ok('留底失败后拒绝写入且原文件不变', /停止写入/.test(msg) && fs.readFileSync(file, 'utf8') === broken);
  }

  // 4.4 正常文件照常读取
  {
    const dir = freshDir('stock-ok');
    const file = path.join(dir, 'stock-log.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: [{ id: 'a', at: 1 }] }), 'utf8');
    const s = new Stock({ filaments: fakeFilaments, file });
    ok('正常流水不加恢复标记', !s.recovery && s.data.items.length === 1, JSON.stringify(s.recovery));
  }
}

(async () => {
  try {
    await testSettingsRecovery();
    await testSafeUrls();
    await testImportBoundaries();
    await testStockRecovery();
  } catch (e) {
    fail++;
    console.error('测试异常：', e && e.stack || e);
  }
  console.log('\n==========================================================');
  console.log('1.2.9 加固测试：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('==========================================================');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  process.exit(fail ? 1 : 0);
})();
