'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const paths = require('../src/core/paths');
const C = require('../src/core/constants');
const { Store } = require('../src/core/store');
const { LibraryService } = require('../src/core/library');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
  }
}

(async () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/renderer/js/components/model-groups.js'), 'utf8');
  const mod = await import('data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64'));
  const { modelBaseName, buildModelGroups, suggestVersionLabel } = mod;

  await test('modelBaseName：正确归一化分件/销钉/副本/创意工坊导出后缀，不误伤单字短名', () => {
    assert.strictEqual(modelBaseName('女武神_v1.3mf'), '女武神');
    assert.strictEqual(modelBaseName('女武神_v2_加销钉.3mf'), '女武神');
    assert.strictEqual(modelBaseName('女武神 (已拆分版本)_PinCraft.3mf'), '女武神');
    assert.strictEqual(modelBaseName('20261222213658_1878b216 (1)+销钉版.3mf'), '20261222213658_1878b216');
    assert.strictEqual(modelBaseName('三只青蛙_Bambu PETG Translucent @BBL H2C.3mf'), '三只青蛙');
    assert.strictEqual(modelBaseName('多色打印 (2).3mf'), '多色打印');
    assert.strictEqual(modelBaseName('Q.3mf'), 'Q');
  });

  await test('buildModelGroups：按优先级（拆出 > 手动组 > 同款变体 > 相似名）叠放并支持切版本', () => {
    const items = [
      { id: '1', title: '女武神', fileName: '女武神.3mf' },
      { id: '2', title: '女武神_加销钉版', fileName: '女武神_加销钉版.3mf' },
      { id: '3', title: '女武神_无支撑', fileName: '女武神_无支撑.3mf', modelGroupId: '__solo__' },
      { id: '4', title: '自定义角色A', fileName: '自定义角色A.3mf', modelGroupId: 'mg_1', modelGroupName: '艾尔登主角' },
      { id: '5', title: '自定义底座B', fileName: '自定义底座B.3mf', modelGroupId: 'mg_1', modelGroupName: '艾尔登主角' },
      { id: '6', title: 'Q', fileName: 'Q.3mf' },
    ];
    const g1 = buildModelGroups(items);
    assert.strictEqual(g1.totalFiles, 6);
    assert.strictEqual(g1.totalGroups, 4, '应归成 4 组：女武神(2)、女武神_无支撑(solo)、艾尔登主角(2)、Q(1)');
    const valkyrie = g1.groupByItemId.get('1');
    assert.strictEqual(valkyrie.count, 2);
    assert.strictEqual(valkyrie.repId, '1');
    assert.strictEqual(suggestVersionLabel(items[1], valkyrie.name), '加销钉版');

    // 切换当前展示版本到 id='2'
    const g2 = buildModelGroups(items, { [valkyrie.key]: '2' });
    assert.strictEqual(g2.groupByKey.get(valkyrie.key).repId, '2');
    assert.ok(g2.items.some((x) => x.id === '2'));
    assert.ok(!g2.items.some((x) => x.id === '1'));
  });

  await test('回归：泛化文件名与体积悬殊文件不被误合并；体积相近同名前缀正常归组', () => {
    const items = [
      // 图三真实误合并案例：多色打印 (2) 29.7MB / (1) 9.6MB / 多色打印 26.6MB
      { id: 'c1', title: '多色打印 (2)', fileName: '多色打印 (2).3mf', size: 29.7 * 1024 * 1024 },
      { id: 'c2', title: '多色打印 (1)', fileName: '多色打印 (1).3mf', size: 9.6 * 1024 * 1024 },
      { id: 'c3', title: '多色打印', fileName: '多色打印.3mf', size: 26.6 * 1024 * 1024 },
      // 同非泛化名但体积差 3 倍（9MB vs 30MB）：不应误合
      { id: 's1', title: '机甲战士', fileName: '机甲战士.3mf', size: 9 * 1024 * 1024 },
      { id: 's2', title: '机甲战士 (2)', fileName: '机甲战士 (2).3mf', size: 30 * 1024 * 1024 },
      // 同非泛化名且体积相近（20MB vs 24MB，1.2 倍）：正常归为一组
      { id: 'ok1', title: '艾尔登女武神', fileName: '艾尔登女武神.3mf', size: 20 * 1024 * 1024 },
      { id: 'ok2', title: '艾尔登女武神_加销钉版', fileName: '艾尔登女武神_加销钉版.3mf', size: 24 * 1024 * 1024 },
    ];
    const res = buildModelGroups(items);
    assert.strictEqual(res.groupByItemId.get('c1').count, 1, '泛化名「多色打印」不得自动误合并');
    assert.strictEqual(res.groupByItemId.get('c2').count, 1);
    assert.strictEqual(res.groupByItemId.get('c3').count, 1);
    assert.strictEqual(res.groupByItemId.get('s1').count, 1, '体积差 3 倍不得误合');
    assert.strictEqual(res.groupByItemId.get('s2').count, 1);
    assert.strictEqual(res.groupByItemId.get('ok1').count, 2, '名字相近 + 体积相近应归组');
    assert.strictEqual(res.groupByItemId.get('ok1').key, res.groupByItemId.get('ok2').key);
    assert.strictEqual(C.DEFAULT_SETTINGS.ui.monitorBar, false, '新用户常驻监控条应默认关闭');
  });

  await test('LibraryService：modelGroupId / modelGroupName / versionLabel 持久化与卡片投影', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-mgrp-'));
    try {
      paths.setDataDir(tmp);
      const store = new Store();
      await store.init();
      const lib = new LibraryService({ store });
      await store.updateLibrary((d) => {
        d.models.m1 = { id: 'm1', title: '角色本体', fileName: '角色本体.3mf', path: 'C:\\a.3mf', status: 'ok', size: 1000, createdAt: 100 };
        d.models.m2 = { id: 'm2', title: '角色销钉版', fileName: '角色销钉版.3mf', path: 'C:\\b.3mf', status: 'ok', size: 1200, createdAt: 200 };
      }, 'seed');
      await lib.bulk(['m1', 'm2'], { modelGroupId: 'mg_hero', modelGroupName: '角色合集' });
      await lib.update('m2', { versionLabel: '加销钉版' });
      const res = lib.query({ project: 'card' });
      const m2 = res.items.find((x) => x.id === 'm2');
      assert.strictEqual(m2.modelGroupId, 'mg_hero');
      assert.strictEqual(m2.modelGroupName, '角色合集');
      assert.strictEqual(m2.versionLabel, '加销钉版');
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
  });

  console.log(`\n模型归组测试：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();
