'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { extractFrom3mf, exportSlicerPresetJson, listParamCatalog, formatParamValue } = require('../src/core/preset-extract');
const { WorkshopService, normalizeCardStyle } = require('../src/core/workshop');
const { WorkshopCloudClient } = require('../src/core/workshop-cloud');
const { validatePlayerId, inspect3mfSecurity } = require('../src/core/workshop-cloud-defaults');
const { FilamentService } = require('../src/core/filaments');
const paths = require('../src/core/paths');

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

function makeSample3mf(outPath, { withDiff = true } = {}) {
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from('<Relationships/>', 'utf8'));
  zip.addFile('3D/3dmodel.model', Buffer.from(
    '<model unit="millimeter"><resources><object id="1"><mesh><vertices>' +
    '<vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/>' +
    '<vertex x="0" y="0" z="20"/><vertex x="20" y="0" z="20"/><vertex x="20" y="20" z="20"/><vertex x="0" y="20" z="20"/>' +
    '</vertices><triangles>' +
    '<triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="3" v3="2"/>' +
    '<triangle v1="4" v2="5" v3="6"/><triangle v1="4" v2="6" v3="7"/>' +
    '<triangle v1="0" v2="1" v3="5"/><triangle v1="0" v2="5" v3="4"/>' +
    '<triangle v1="2" v2="3" v3="7"/><triangle v1="2" v2="7" v3="6"/>' +
    '</triangles></mesh></object></resources><build><item objectid="1"/></build></model>', 'utf8'));

  const cfg = {
    print_settings_id: '手办测试',
    printer_model: 'Bambu Lab A1',
    nozzle_diameter: '0.4',
    layer_height: '0.2',
    wall_loops: '2',
    sparse_infill_density: '8%',
    sparse_infill_pattern: 'gyroid',
    outer_wall_speed: '120',
    enable_support: '1',
    support_type: 'tree(auto)',
    filament_settings_id: ['petg240'],
    filament_type: ['PETG'],
    filament_vendor: ['JAYO'],
    nozzle_temperature: ['240'],
    textured_plate_temp: ['70'],
    filament_flow_ratio: ['0.95'],
    filament_max_volumetric_speed: ['14'],
    filament_retraction_length: ['0.8'],
    filament_retraction_speed: ['30'],
    filament_cost: ['48'],
  };
  if (withDiff) {
    cfg.different_settings_to_system = [
      'sparse_infill_density;sparse_infill_pattern;outer_wall_speed;enable_support;support_type',
      'nozzle_temperature',
    ];
  }
  zip.addFile('Metadata/project_settings.config', Buffer.from(JSON.stringify(cfg), 'utf8'));
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64');
  zip.addFile('Metadata/plate_1.png', png1x1);
  zip.writeZip(outPath);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-workshop-'));
  try {
    const dataDir = path.join(tmp, 'data');
    paths.setDataDir(dataDir);

    await test('3MF 差异提取（带 different_settings_to_system）：仅显示修改项，不显示未改默认项', () => {
      const f = path.join(tmp, 'diff.3mf');
      makeSample3mf(f, { withDiff: true });
      const res = extractFrom3mf(f);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.diffSource, 'system_diff');
      assert.strictEqual(res.processPreset.diffParams.length, 5, '应只提取 5 项改动参数');
      const keys = res.processPreset.diffParams.map((p) => p.key);
      assert.ok(keys.includes('sparse_infill_pattern'));
      assert.ok(!keys.includes('wall_loops'), '未改动的 wall_loops 不应出现');
      const gyroid = res.processPreset.diffParams.find((p) => p.key === 'sparse_infill_pattern');
      assert.strictEqual(gyroid.displayValue, '螺旋体');
      assert.strictEqual(res.filaments[0].nozzleTemp, '240');
      assert.strictEqual(res.filaments[0].flowRatio, '0.95');
    });

    await test('3MF 差异提取（无 different_settings_to_system 兜底）：相对 0.20mm Standard 基线差集', () => {
      const f = path.join(tmp, 'nodiff.3mf');
      makeSample3mf(f, { withDiff: false });
      const res = extractFrom3mf(f);
      assert.strictEqual(res.diffSource, 'baseline_020');
      const keys = res.processPreset.diffParams.map((p) => p.key);
      assert.ok(keys.includes('sparse_infill_pattern'));
      assert.ok(keys.includes('outer_wall_speed'));
      assert.ok(!keys.includes('layer_height'), '默认 0.2mm 层高未改不应出现');
      assert.ok(!keys.includes('wall_loops'), '默认 2 层墙未改不应出现');
    });

    await test('多参数 3MF 提取：精准抽出多槽耗材与 20+ 改动项及内嵌封面图', () => {
      const f = path.join(tmp, 'multi-param.3mf');
      const z = new AdmZip();
      z.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
      z.addFile('_rels/.rels', Buffer.from('<Relationships/>', 'utf8'));
      z.addFile('3D/3dmodel.model', Buffer.from('<model/>', 'utf8'));
      const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
      z.addFile('Metadata/plate_1.png', png1x1);
      const diffKeys = [
        'layer_height', 'wall_loops', 'sparse_infill_density', 'sparse_infill_pattern',
        'outer_wall_speed', 'inner_wall_speed', 'enable_support', 'support_type',
        'support_style', 'seam_position', 'wall_generator', 'ironing_type',
      ];
      z.addFile('Metadata/project_settings.config', Buffer.from(JSON.stringify({
        print_settings_id: '手办高精测试',
        printer_model: 'Bambu Lab A1 mini',
        nozzle_diameter: '0.4',
        layer_height: '0.12',
        wall_loops: '3',
        sparse_infill_density: '10%',
        sparse_infill_pattern: 'gyroid',
        outer_wall_speed: '120',
        inner_wall_speed: '180',
        enable_support: '1',
        support_type: 'tree(auto)',
        support_style: 'organic',
        seam_position: 'back',
        wall_generator: 'arachne',
        ironing_type: 'top',
        filament_settings_id: ['petg220', 'pla_matte'],
        filament_type: ['PETG', 'PLA'],
        filament_colour: ['#112233', '#FFFFFF'],
        nozzle_temperature: ['220', '210'],
        textured_plate_temp: ['70', '55'],
        different_settings_to_system: [diffKeys.join(';'), 'nozzle_temperature', ''],
      }), 'utf8'));
      z.writeZip(f);

      const res = extractFrom3mf(f);
      assert.strictEqual(res.processPreset.name, '手办高精测试');
      assert.strictEqual(res.processPreset.diffParams.length, diffKeys.length);
      assert.strictEqual(res.filaments.length, 2);
      assert.strictEqual(res.filaments[0].name, 'petg220');
      assert.strictEqual(res.filaments[0].nozzleTemp, '220');
      assert.ok(res.cover && res.cover.data.length > 20);
    });

    await test('白名单卡片样式校验：非法版式/色值/XSS 自动回退安全值', () => {
      const st = normalizeCardStyle({
        layout: 'evil<script>',
        accent: 'red;background:url(x)',
        badge: '0.4喷嘴可打',
        badgePos: 'tl',
        pinnedKeys: ['a', 'b', 'c', 'd', 'e'],
      });
      assert.strictEqual(st.layout, 'classic');
      assert.strictEqual(st.accent, '#4F46E5');
      assert.strictEqual(st.pinnedKeys.length, 4);
    });

    await test('三类卡片 CRUD + 导出切片预设 JSON + 耗材导入联动 + .pscard.zip 分享包往返', async () => {
      const filaments = new FilamentService({ language: 'zh-CN' });
      await filaments.init();
      const ws = new WorkshopService({ dataDir, filaments });
      await ws.init();

      const f3mf = path.join(tmp, 'sample.3mf');
      makeSample3mf(f3mf, { withDiff: true });

      // 1) 参数卡从 3MF 提取并创建 + 导出切片 JSON
      const inspected = await ws.inspect3mfForCard(f3mf);
      const pCard = await ws.create({
        kind: 'preset',
        name: inspected.processPreset.name,
        basePreset: inspected.processPreset.basePreset,
        printerModel: inspected.processPreset.printerModel,
        nozzleDiameter: inspected.processPreset.nozzleDiameter,
        diffParams: inspected.processPreset.diffParams,
        rawDiffMap: inspected.processPreset.rawDiffMap,
        image: inspected.image,
        cardStyle: { layout: 'spec', accent: '#10b981', badge: '手办专用', badgePos: 'tr', pinnedKeys: inspected.processPreset.pinnedKeys },
      });
      const jsonOut = ws.exportPresetJson(pCard.id);
      const parsedJson = JSON.parse(jsonOut.content);
      assert.strictEqual(parsedJson.type, 'process');
      assert.strictEqual(parsedJson.sparse_infill_pattern, 'gyroid');
      assert.strictEqual(parsedJson.outer_wall_speed, '120');

      // 2) 耗材卡创建 + 一键导入到 PrintShelf 耗材管理
      const fCard = await ws.create({
        kind: 'filament',
        name: 'JAYO PETG 黑',
        brand: 'JAYO',
        filamentType: 'PETG',
        color: '#222434',
        pricePerKg: 48,
        nozzleTemp: '240',
        bedTemp: '70',
        flowRatio: '0.95',
        channelName: '拼多多官方店',
        channelUrl: 'https://example.com/petg',
        image: inspected.image,
      });
      const importedFil = await ws.importToFilaments(fCard.id);
      assert.strictEqual(importedFil.name, 'JAYO PETG 黑');
      assert.strictEqual(importedFil.pricePerKg, 48);
      assert.ok(importedFil.params.includes('240'));

      // 3) 测试件卡导入 3MF + 导出/导入 .pscard.zip 往返
      const benchImp = await ws.importBenchmarkModel(f3mf);
      const bCard = await ws.create({
        kind: 'benchmark',
        name: '小船综合测试',
        testType: 'benchy',
        modelFile: benchImp.modelFile,
        modelFileName: benchImp.modelFileName,
        fileSize: benchImp.fileSize,
        image: benchImp.image,
        guide: '观察船底文字与烟囱接缝',
      });
      assert.strictEqual(ws.stats().total, 3);

      const pkgPath = path.join(tmp, 'bench.pscard.zip');
      await ws.exportCardPackage(bCard.id, pkgPath);
      assert.ok(fs.existsSync(pkgPath));

      const importedCard = await ws.importCardPackage(pkgPath);
      assert.strictEqual(importedCard.kind, 'benchmark');
      assert.strictEqual(importedCard.name, '小船综合测试');
      assert.strictEqual(importedCard.cloudId, null, '离线分享包导入应重置 cloudId');
      assert.ok(importedCard.modelFile && fs.existsSync(ws.getModelFilePath(importedCard)));
      assert.strictEqual(ws.stats().total, 4);
    });

    await test('回归：手动改动参数中文格式化 + 非 0.20mm 基准不误标 0.20 默认值 + 3MF 回抽提取', async () => {
      const f = path.join(tmp, 'ret.3mf');
      makeSample3mf(f, { withDiff: true });
      const res = extractFrom3mf(f);
      assert.strictEqual(res.filaments[0].retraction, '0.8 mm / 30 mm/s');

      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-reg1') });
      await ws.init();
      const card020 = await ws.create({
        kind: 'preset',
        name: '手动改值测试',
        basePreset: '0.20mm Standard',
        diffParams: [
          { key: 'sparse_infill_pattern', value: 'gyroid', displayValue: 'gyroid' },
          { key: 'enable_support', value: '1', displayValue: '1' },
          { key: 'outer_wall_speed', value: '150', displayValue: '150' },
        ],
      });
      const byKey = Object.fromEntries(card020.diffParams.map((p) => [p.key, p]));
      assert.strictEqual(byKey.sparse_infill_pattern.displayValue, '螺旋体');
      assert.strictEqual(byKey.enable_support.displayValue, '开启');
      assert.strictEqual(byKey.outer_wall_speed.displayValue, '150 mm/s');
      assert.strictEqual(byKey.outer_wall_speed.defaultValue, '200 mm/s');

      const card012 = await ws.create({
        kind: 'preset',
        name: '0.12mm 基准测试',
        basePreset: '0.12mm High Quality',
        diffParams: [{ key: 'outer_wall_speed', value: '120' }],
      });
      assert.strictEqual(card012.diffParams[0].displayValue, '120 mm/s');
      assert.strictEqual(card012.diffParams[0].defaultValue, '', '非 0.20mm 基准不得显示 0.20mm 划线默认值');

      // 枚举与开关中文下拉选项 + 空格键翻译校验
      assert.strictEqual(formatParamValue('ironing_type', 'no ironing'), '无熨烫');
      assert.strictEqual(formatParamValue('internal_solid_infill_pattern', 'zig-zag'), '之字形');
      const cat = Object.fromEntries(listParamCatalog().map((c) => [c.key, c]));
      assert.ok(Array.isArray(cat.ironing_type.options) && cat.ironing_type.options.some((o) => o.label === '无熨烫'));
      assert.ok(Array.isArray(cat.internal_solid_infill_pattern.options) && cat.internal_solid_infill_pattern.options.some((o) => o.value === 'zig-zag' && o.label === '之字形'));
      assert.ok(Array.isArray(cat.sparse_infill_pattern.options) && cat.sparse_infill_pattern.options.some((o) => o.value === 'gyroid' && o.label === '螺旋体'));
      assert.ok(Array.isArray(cat.enable_arc_fitting.options) && cat.enable_arc_fitting.options.length === 2);
    });

    await test('回归：孤儿附件自动回收（更新换图/删卡清文件，共享引用保留）+ dryingTip 持久化', async () => {
      const dDir = path.join(tmp, 'data-gc');
      const filaments = new FilamentService({ language: 'zh-CN' });
      await filaments.init();
      const ws = new WorkshopService({ dataDir: dDir, filaments });
      await ws.init();

      const pngA = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
      // 略微改一点尾部 chunk 得到不同 sha1 的合法 PNG
      const pngB = Buffer.concat([pngA, Buffer.from('B')]);
      const imgA = await ws.saveImageBuffer(pngA);
      const imgB = await ws.saveImageBuffer(pngB);
      assert.notStrictEqual(imgA, imgB);

      const c1 = await ws.create({
        kind: 'filament',
        name: '干燥测试耗材',
        dryingTip: '55℃ 烘 4 小时',
        image: imgA,
      });
      const c2 = await ws.create({ kind: 'filament', name: '共享封面耗材', image: imgA });
      assert.strictEqual(c1.dryingTip, '55℃ 烘 4 小时');
      const impFil = await ws.importToFilaments(c1.id);
      assert.ok(impFil.note.includes('55℃ 烘 4 小时'));

      // c1 换封面成 imgB：imgA 仍被 c2 引用，不能删
      await ws.update(c1.id, { image: imgB });
      assert.ok(fs.existsSync(ws.getImagePath(imgA)), '被其他卡片引用的图不能误删');
      assert.ok(fs.existsSync(ws.getImagePath(imgB)));

      // 删 c1：imgB 失去引用应自动回收；imgA 仍在
      await ws.remove(c1.id);
      assert.ok(!fs.existsSync(ws.getImagePath(imgB)), '失去引用的旧图应被自动回收');
      assert.ok(fs.existsSync(ws.getImagePath(imgA)));

      // 删 c2：imgA 也失去引用应被回收
      await ws.remove(c2.id);
      assert.ok(!fs.existsSync(ws.getImagePath(imgA)), '所有引用移除后应回收图片');
    });

    await test('回归：.pscard.zip 拒绝路径穿越条目（zip-slip）与超限载荷', async () => {
      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-zipsec') });
      await ws.init();
      const badPkg = path.join(tmp, 'evil.pscard.zip');
      const zip = new AdmZip();
      zip.addFile('card.json', Buffer.from(JSON.stringify({
        format: 'printshelf-workshop-card',
        version: 1,
        coverEntry: '../escape.png',
        card: { kind: 'preset', name: '坏包' },
      }), 'utf8'));
      zip.writeZip(badPkg);
      await assert.rejects(() => ws.importCardPackage(badPkg), /非法条目路径/);
    });

    await test('回归：云端 v2 身份门禁 + TAG 校验 + 防病毒 3MF + 投票与管理员 RPC + 下载去重', async () => {
      // 1) 工坊 ID 规则校验（支持中文/英文/数字/_/-，2~20位）
      assert.strictEqual(validatePlayerId('大明3D').ok, true);
      assert.strictEqual(validatePlayerId('Print_01-cn').ok, true);
      assert.strictEqual(validatePlayerId('a').ok, false);
      assert.strictEqual(validatePlayerId('带 空格').ok, false);
      assert.strictEqual(validatePlayerId('<script>').ok, false);

      // 2) 3MF 防病毒安检：拦截含 .exe 与路径穿越的伪装包
      const evilZip = new AdmZip();
      evilZip.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
      evilZip.addFile('3D/3dmodel.model', Buffer.from('<model/>', 'utf8'));
      evilZip.addFile('payload/trojan.exe', Buffer.from('MZfake'));
      assert.strictEqual(inspect3mfSecurity(evilZip.toBuffer()).ok, false);

      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-cloud') });
      await ws.init();
      const calls = [];
      const uuid1 = '11111111-2222-4333-8444-555555555555';
      const uuidNew = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const mockFetch = async (url, opts = {}) => {
        calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body, headers: opts.headers || {} });
        const u = String(url);
        if (u.includes('/rest/v1/workshop_cards?')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([
              { id: uuid1, kind: 'preset', name: '0.12手办', author: 'Alice', tags: ['手办精细'], payload: { basePreset: '0.12mm Standard', diffParams: [] }, likes: 3, dislikes: 1, downloads: 5, created_at: '2026-12-01T00:00:00Z' },
            ]),
          };
        }
        if (u.includes('/rpc/publish_workshop_card')) {
          const b = JSON.parse(String(opts.body || '{}'));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, cloud_id: b.p_card_id || uuidNew, updated: !!b.p_card_id }),
          };
        }
        if (u.includes('/rpc/vote_workshop_card')) {
          const b = JSON.parse(String(opts.body || '{}'));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, likes: b.p_vote === 1 ? 4 : 3, dislikes: b.p_vote === -1 ? 2 : 1, my_vote: b.p_vote }),
          };
        }
        if (u.includes('/rpc/admin_verify')) {
          const b = JSON.parse(String(opts.body || '{}'));
          return { ok: true, status: 200, text: async () => String(b.p_secret === 'dev-secret-999') };
        }
        if (u.includes('/rpc/admin_manage_card')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, affected: 1, action: 'delete' }) };
        }
        if (u.includes('/rpc/list_my_workshop_cards')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([
              { id: uuidNew, kind: 'preset', name: '我的手办参数', author: '大明3D', tags: ['手办精细'], payload: {}, likes: 2, dislikes: 0, downloads: 7, status: 'published', created_at: '2026-12-29T00:00:00Z' },
            ]),
          };
        }
        if (u.includes('/rpc/delete_own_workshop_card')) {
          const b = JSON.parse(String(opts.body || '{}'));
          const allowed = b.p_card_id === uuidNew && b.p_device_token === ws.getAuthorProfile().deviceToken;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(allowed ? { ok: true, deleted: true, affected: 1 } : { ok: false, deleted: false, error: '只能删除你自己上传的卡片' }),
          };
        }
        if (u.includes('/rpc/increment_workshop_counter')) {
          return { ok: true, status: 200, text: async () => 'null' };
        }
        return { ok: true, status: 200, text: async () => '[]' };
      };

      const cloud = new WorkshopCloudClient({
        getConfig: () => ({ cloudUrl: 'https://demo.supabase.co', cloudAnonKey: 'anon_test_key' }),
        fetchImpl: mockFetch,
      });

      // 3) 带小数点关键字 + TAG 筛选
      const listRes = await cloud.list({ keyword: '0.12', tag: '手办精细' });
      assert.strictEqual(listRes.items.length, 1);
      assert.strictEqual(listRes.items[0].dislikes, 1);
      const listUrl = decodeURIComponent(calls[0].url);
      assert.ok(listUrl.includes('"*0.12*"'), 'PostgREST 搜索词应加引号保护小数点: ' + listUrl);
      assert.ok(listUrl.includes('cs.{"手办精细"}'), '应支持 TAG 数组过滤: ' + listUrl);

      // 4) 未设置工坊 ID 时：禁止上传和下载
      const localCard = await ws.create({ kind: 'preset', name: '我的手办参数', tags: [] });
      await assert.rejects(() => cloud.publish(localCard, ws), /工匠ID/);
      await assert.rejects(() => cloud.download(listRes.items[0], ws), /工匠ID/);

      // 5) 设置中文+数字工坊 ID 后：无 TAG 仍拦截；有 TAG 后发布走 publish_workshop_card RPC
      await ws.setAuthorNickname('大明3D');
      await assert.rejects(() => cloud.publish(localCard, ws), /TAG/);
      await ws.update(localCard.id, { tags: ['手办精细', '螺旋体填充'] });

      const pub1 = await cloud.publish(ws.get(localCard.id), ws);
      assert.strictEqual(pub1.cloudId, uuidNew);
      assert.strictEqual(pub1.updated, false);
      assert.strictEqual(ws.get(localCard.id).cloudId, uuidNew);
      const pub2 = await cloud.publish(ws.get(localCard.id), ws);
      assert.strictEqual(pub2.updated, true);

      // 6) 点赞 / 点踩 / 管理员口令校验与删卡 / 「我的上传」查询与普通玩家仅可删自己卡片
      const vUp = await cloud.vote(uuid1, 1, 'tok_1234567890');
      assert.strictEqual(vUp.likes, 4);
      const vDown = await cloud.vote(uuid1, -1, 'tok_1234567890');
      assert.strictEqual(vDown.dislikes, 2);
      assert.strictEqual((await cloud.adminVerify('wrong')).ok, false);
      assert.strictEqual((await cloud.adminVerify('dev-secret-999')).ok, true);
      assert.strictEqual((await cloud.adminManage(uuid1, 'delete', 'dev-secret-999')).ok, true);

      const mineRes = await cloud.listMine(ws.getAuthorProfile().deviceToken);
      assert.strictEqual(mineRes.items.length, 1);
      assert.strictEqual(mineRes.items[0].isMine, true);
      await assert.rejects(() => cloud.deleteOwn(uuid1, ws.getAuthorProfile().deviceToken), /只能删除你自己/);
      const delOwnRes = await cloud.deleteOwn(uuidNew, ws.getAuthorProfile().deviceToken);
      assert.strictEqual(delOwnRes.deleted, true);

      // 7) 下载去重：二次下载同一 cloudId 直接返回已有卡
      const dl1 = await cloud.download(listRes.items[0], ws);
      assert.strictEqual(dl1.cloudId, uuid1);
      assert.ok(!dl1.alreadyDownloaded);
      const dl2 = await cloud.download(listRes.items[0], ws);
      assert.strictEqual(dl2.alreadyDownloaded, true);
      assert.strictEqual(dl2.id, dl1.id);
    });

    await test('回归：参数卡一键导入到 3MF（同目录生成不覆盖副本、合并 diff、保留原模型与耗材、无 config 兜底）', async () => {
      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-apply') });
      await ws.init();
      const card = await ws.create({
        kind: 'preset',
        name: '手办高精',
        basePreset: '0.20mm Standard',
        diffParams: [
          { key: 'layer_height', value: '0.12' },
          { key: 'sparse_infill_pattern', value: 'gyroid' },
          { key: 'outer_wall_speed', value: '90' },
        ],
      });

      // 场景 A：已有 project_settings.config 的正常项目 3MF
      const srcA = path.join(tmp, 'target-model.3mf');
      makeSample3mf(srcA, { withDiff: true });
      const origStat = fs.statSync(srcA);
      const r1 = await ws.applyPresetTo3mf(card.id, srcA);
      assert.strictEqual(r1.appliedCount, 3);
      assert.strictEqual(r1.hadProjectConfig, true);
      assert.notStrictEqual(path.resolve(r1.outPath), path.resolve(srcA), '不得覆盖原 3MF 文件');
      assert.ok(fs.existsSync(r1.outPath));
      assert.strictEqual(fs.statSync(srcA).size, origStat.size, '原文件应原封不动');

      const outZip = new AdmZip(r1.outPath);
      const outCfg = JSON.parse(outZip.readAsText('Metadata/project_settings.config'));
      assert.strictEqual(outCfg.layer_height, '0.12');
      assert.strictEqual(outCfg.sparse_infill_pattern, 'gyroid');
      assert.strictEqual(outCfg.outer_wall_speed, '90');
      assert.strictEqual(outCfg.print_settings_id, '手办高精');
      assert.strictEqual(outCfg.printer_model, 'Bambu Lab A1', '原机型字段必须保留');
      assert.strictEqual(outCfg.filament_settings_id[0], 'petg240', '原耗材槽位必须保留');
      const diffKeys = String(outCfg.different_settings_to_system[0] || '').split(';');
      assert.ok(diffKeys.includes('layer_height') && diffKeys.includes('outer_wall_speed') && diffKeys.includes('enable_support'));

      // 同目录重复套用应自动编号 (2)，不覆盖前一个副本
      const r2 = await ws.applyPresetTo3mf(card.id, srcA);
      assert.notStrictEqual(r2.outPath, r1.outPath);
      assert.ok(/\(2\)\.3mf$/i.test(r2.outPath));

      // 场景 B：纯几何 3MF（无 Metadata/project_settings.config）也能安全补写
      const srcB = path.join(tmp, 'pure-mesh.3mf');
      const pureZip = new AdmZip();
      pureZip.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
      pureZip.addFile('3D/3dmodel.model', Buffer.from('<model/>', 'utf8'));
      pureZip.writeZip(srcB);
      const r3 = await ws.applyPresetTo3mf(card.id, srcB);
      assert.strictEqual(r3.hadProjectConfig, false);
      const outCfgB = JSON.parse(new AdmZip(r3.outPath).readAsText('Metadata/project_settings.config'));
      assert.strictEqual(outCfgB.layer_height, '0.12');
      assert.strictEqual(outCfgB.print_settings_id, '手办高精');
    });

    await test('回归：耗材卡一键替换 3MF 耗材丝预设（单槽/全槽、范围温解析、光面/纹理热床、保留工艺与涂色）', async () => {
      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-apply-fil') });
      await ws.init();
      const fCard = await ws.create({
        kind: 'filament',
        name: 'Bambu PETG Translucent',
        brand: 'Bambu',
        filamentType: 'PETG',
        color: '#8B5CF6',
        pricePerKg: 25,
        nozzleTemp: '240-250',
        bedTemp: '70',
        flowRatio: '0.97',
        maxVolumetricSpeed: '6',
        retraction: '0.8 mm / 30 mm/s',
      });

      // 构造 2 槽位 3MF（验证 slotScope: 'first' 保留 2 号槽，slotScope: 'all' 全替换）
      const src2 = path.join(tmp, 'two-slot.3mf');
      const z2 = new AdmZip();
      z2.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
      z2.addFile('3D/3dmodel.model', Buffer.from('<model/>', 'utf8'));
      z2.addFile('Metadata/project_settings.config', Buffer.from(JSON.stringify({
        print_settings_id: '0.20mm Standard @BBL A2L',
        filament_settings_id: ['Generic PLA', 'Slot2 ABS'],
        filament_type: ['PLA', 'ABS'],
        filament_colour: ['#7C3AED', '#EF4444'],
        nozzle_temperature: ['220', '260'],
        hot_plate_temp: ['55', '90'],
        textured_plate_temp: ['55', '90'],
        different_settings_to_system: ['outer_wall_speed', '', ''],
      }), 'utf8'));
      z2.writeZip(src2);

      const r1 = await ws.applyFilamentTo3mf(fCard.id, src2, { slotScope: 'first', slicerRoots: [] });
      assert.deepStrictEqual(r1.replacedSlots, [1]);
      assert.notStrictEqual(path.resolve(r1.outPath), path.resolve(src2));
      const cfg1 = JSON.parse(new AdmZip(r1.outPath).readAsText('Metadata/project_settings.config'));
      assert.strictEqual(cfg1.print_settings_id, '0.20mm Standard @BBL A2L', '工艺预设必须原样保留');
      assert.deepStrictEqual(cfg1.filament_colour, ['#7C3AED', '#EF4444'], '原模型多色涂色必须保留');
      assert.strictEqual(cfg1.filament_settings_id[0], 'Bambu PETG Translucent');
      assert.strictEqual(cfg1.filament_settings_id[1], 'Slot2 ABS', '仅换 1 号槽时 2 号槽不得被改');
      assert.strictEqual(cfg1.filament_type[0], 'PETG');
      assert.strictEqual(cfg1.filament_type[1], 'ABS');
      assert.strictEqual(cfg1.nozzle_temperature[0], '245');
      assert.strictEqual(cfg1.nozzle_temperature_range_low[0], '240');
      assert.strictEqual(cfg1.nozzle_temperature_range_high[0], '250');
      assert.strictEqual(cfg1.hot_plate_temp[0], '70', '光面 PEI 热床温度应同步写入');
      assert.strictEqual(cfg1.textured_plate_temp[0], '70', '纹理 PEI 热床温度应同步写入');
      assert.strictEqual(cfg1.filament_flow_ratio[0], '0.97');
      assert.strictEqual(cfg1.filament_max_volumetric_speed[0], '6');
      assert.strictEqual(cfg1.filament_retraction_length[0], '0.8');
      assert.strictEqual(cfg1.filament_retraction_length[1], 'nil', '仅换 1 号槽时缺失回抽键不得把 0.8 污染到 2 号槽');
      assert.strictEqual(cfg1.filament_retraction_speed[0], '30');
      assert.strictEqual(cfg1.filament_retraction_speed[1], 'nil', '仅换 1 号槽时缺失回抽速度不得污染到 2 号槽');
      assert.strictEqual(cfg1.nozzle_temperature_initial_layer[0], '245');
      assert.strictEqual(cfg1.nozzle_temperature_initial_layer[1], '260', '仅换 1 号槽时 2 号槽首层喷嘴温应沿用原 2 号槽 260℃');
      assert.strictEqual(cfg1.hot_plate_temp[1], '90', '仅换 1 号槽时 2 号槽热床温必须保持原 90℃');
      assert.strictEqual(cfg1.filament_cost[0], '25');
      assert.strictEqual(cfg1.filament_cost[1], '0');
      assert.ok(String(cfg1.different_settings_to_system[1]).includes('nozzle_temperature'));

      const rAll = await ws.applyFilamentTo3mf(fCard.id, src2, { slotScope: 'all', slicerRoots: [] });
      assert.deepStrictEqual(rAll.replacedSlots, [1, 2]);
      const cfgAll = JSON.parse(new AdmZip(rAll.outPath).readAsText('Metadata/project_settings.config'));
      assert.deepStrictEqual(cfgAll.filament_settings_id, ['Bambu PETG Translucent', 'Bambu PETG Translucent']);
      assert.deepStrictEqual(cfgAll.filament_type, ['PETG', 'PETG']);
    });

    await test('回归：工坊 ID 可自由修改且本机 deviceToken 永不变（不影响历史归属），禁止清空', async () => {
      const ws = new WorkshopService({ dataDir: path.join(tmp, 'id-free') });
      await ws.init();
      const tok0 = ws.getAuthorProfile().deviceToken;
      assert.ok(tok0 && tok0.startsWith('ps_'));

      const p1 = await ws.setAuthorNickname('胶佬一号');
      assert.strictEqual(p1.nickname, '胶佬一号');
      assert.strictEqual(p1.deviceToken, tok0);

      await assert.rejects(() => ws.setAuthorNickname(''), /不能清空/);

      const p2 = await ws.setAuthorNickname('胶佬二号');
      assert.strictEqual(p2.nickname, '胶佬二号');
      assert.strictEqual(p2.deviceToken, tok0);

      const p3 = await ws.setAuthorNickname('胶佬三号');
      assert.strictEqual(p3.nickname, '胶佬三号');
      assert.strictEqual(p3.deviceToken, tok0);
    });

    await test('安全与稳健性回归：WebP 保存、3MF 白名单扩展名、损坏抢救 deviceToken、SSRF/416/sb_publishable 头与载荷预检', async () => {
      // 1) WebP 真实魔数放行，SVG 拒绝
      const wsDir = path.join(tmp, 'data-hardening');
      const ws = new WorkshopService({ dataDir: wsDir });
      await ws.init();
      const fakeWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x18, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(16)]);
      const webpName = await ws.saveImageBuffer(fakeWebp);
      assert.ok(webpName.endsWith('.webp'));
      await assert.rejects(() => ws.saveImageBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), /仅支持/);

      // 2) list({ kind: 'all', testType }) 严格只返回匹配的 benchmark
      await ws.create({ kind: 'preset', name: '普通参数卡' });
      await ws.create({ kind: 'benchmark', name: '小船测试', testType: 'benchy' });
      const onlyBenchy = ws.list({ kind: 'all', testType: 'benchy' });
      assert.strictEqual(onlyBenchy.length, 1);
      assert.strictEqual(onlyBenchy[0].kind, 'benchmark');

      // 3) 损坏 workshop.json 时自动备份并抢救原 deviceToken & 工匠ID
      const origProfile = await ws.setAuthorNickname('抢救测试号');
      await ws.flush();
      const wsFile = path.join(wsDir, 'workshop.json');
      const brokenJson = fs.readFileSync(wsFile, 'utf8').slice(0, 240) + '{broken!!!';
      fs.writeFileSync(wsFile, brokenJson, 'utf8');
      const wsRecovered = new WorkshopService({ dataDir: wsDir });
      await wsRecovered.init();
      assert.strictEqual(wsRecovered.getAuthorProfile().deviceToken, origProfile.deviceToken, '损坏恢复应保住 deviceToken');
      assert.strictEqual(wsRecovered.getAuthorProfile().nickname, '抢救测试号', '损坏恢复应保住工匠ID');
      assert.ok(fs.readdirSync(wsDir).some((f) => f.startsWith('workshop.json.corrupt-')), '应保留损坏文件备份');

      // 4) 3MF 白名单拦截 .svg / .html / 路径穿越
      const svgZip = new AdmZip();
      svgZip.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
      svgZip.addFile('3D/3dmodel.model', Buffer.from('<model/>', 'utf8'));
      svgZip.addFile('Metadata/xss.svg', Buffer.from('<svg/>', 'utf8'));
      assert.strictEqual(inspect3mfSecurity(svgZip.toBuffer()).ok, false);

      // 5) CloudClient：sb_publishable_ 不带 Authorization 头、limit/offset 分页、SSRF 拦截、payload 清洗与 32KB 预检
      let lastHeaders = null;
      let lastUrl = '';
      let uploadCalls = 0;
      const cloudPub = new WorkshopCloudClient({
        getConfig: () => ({ cloudUrl: 'https://demo.supabase.co', cloudAnonKey: 'sb_publishable_test123' }),
        fetchImpl: async (url, opts = {}) => {
          lastUrl = String(url);
          lastHeaders = opts.headers || {};
          if (lastUrl.includes('/storage/v1/object/')) uploadCalls++;
          if (lastUrl.includes('/rest/v1/workshop_cards?')) {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify([{
                id: '22222222-3333-4444-8555-666666666666',
                kind: 'preset',
                name: '云卡安全测试',
                author: 'Tester',
                tags: ['PLA'],
                cover_url: 'https://evil.attacker.com/storage/v1/object/public/workshop-img/ssrf.jpg',
                model_url: 'workshop-3mf/../../etc/passwd',
                payload: {
                  image: '../../secret.png',
                  isMine: true,
                  color: 'red;background:url(x)',
                  diffParams: [null, 'bad', { key: 'layer_height', value: '0.16', displayValue: '0.16 mm' }],
                },
                likes: 1,
                dislikes: 0,
                downloads: 2,
                created_at: '2026-12-29T00:00:00Z',
              }]),
            };
          }
          return { ok: true, status: 200, text: async () => '{}' };
        },
      });
      const resList = await cloudPub.list({ page: 2, pageSize: 12 });
      assert.strictEqual(lastHeaders.Authorization, undefined, 'sb_publishable_ key 不应携带 Authorization 头');
      assert.strictEqual(lastHeaders.Range, undefined, '应使用 limit/offset 代替 Range 头以避开 416');
      assert.ok(lastUrl.includes('limit=12') && lastUrl.includes('offset=12'), '应包含 limit & offset 参数');
      const mapped = resList.items[0];
      assert.strictEqual(mapped.coverUrl, '', '第三方域名的 coverUrl 必须被清空拦截');
      assert.strictEqual(mapped.modelUrl, '', '含 .. 的 modelUrl 必须被清空拦截');
      assert.strictEqual(mapped.image, undefined, '云端 payload 不得注入本地 image 路径');
      assert.strictEqual(mapped.isMine, undefined, '云端 payload 不得伪造 isMine');
      assert.strictEqual(mapped.color, '#64748B', '非法 color 应回退安全十六进制');
      assert.strictEqual(mapped.diffParams.length, 1, '畸形 diffParams 项应被过滤');

      // 超过 32KB 载荷在上传 Storage 附件前即被拦截（0 次 Storage 上传请求）
      const hugeCard = await wsRecovered.create({
        kind: 'preset',
        name: '超大载荷',
        tags: ['PLA'],
        image: webpName,
        note: '备'.repeat(1800),
        diffParams: Array.from({ length: 120 }, (_, idx) => ({
          key: 'param_key_' + idx,
          label: '超长参数标签名称测试_' + idx,
          value: 'v'.repeat(110),
        })),
        rawDiffMap: Object.fromEntries(Array.from({ length: 160 }, (_, idx) => ['k_' + idx, 'x'.repeat(155)])),
      });
      await assert.rejects(() => cloudPub.publish(hugeCard, wsRecovered), /32KB/);
      assert.strictEqual(uploadCalls, 0, '超限载荷应在上传 Storage 前就被拦截');
    });

    await test('回归：耗材卡整槽替换彻底清除原 PLA 残留，并支持 1:1 匹配本机 Bambu 预设继承链与快照还原', async () => {
      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-slicer-fil') });
      await ws.init();

      // 构造模拟本机 Bambu Studio 目录（含 system 继承链 + user/petg225测试.json）
      const mockBambu = path.join(tmp, 'mock-bambu');
      const sysFil = path.join(mockBambu, 'system', 'BBL', 'filament');
      const usrFil = path.join(mockBambu, 'user', '10001', 'filament');
      fs.mkdirSync(sysFil, { recursive: true });
      fs.mkdirSync(usrFil, { recursive: true });
      fs.writeFileSync(path.join(sysFil, 'fdm_filament_common.json'), JSON.stringify({
        type: 'filament', name: 'fdm_filament_common', from: 'system', instantiation: 'false',
        filament_diameter: ['1.75'], filament_shrink: ['100%'], required_nozzle_HRC: ['3'],
        filament_adhesiveness_category: ['100'], filament_metal_stickiness: ['None'],
        fan_min_speed: ['100'], fan_max_speed: ['100'], impact_strength_z: ['13.8'],
        filament_density: ['1.24'], temperature_vitrification: ['45'],
      }));
      fs.writeFileSync(path.join(sysFil, 'fdm_filament_pet.json'), JSON.stringify({
        type: 'filament', name: 'fdm_filament_pet', inherits: 'fdm_filament_common', from: 'system', instantiation: 'false',
        filament_type: ['PETG'], filament_adhesiveness_category: ['300'], filament_metal_stickiness: ['High'],
        filament_density: ['1.27'], temperature_vitrification: ['60'], cool_plate_temp: ['0'], cool_plate_temp_initial_layer: ['0'],
      }));
      fs.writeFileSync(path.join(sysFil, 'Bambu PETG Basic @base.json'), JSON.stringify({
        type: 'filament', name: 'Bambu PETG Basic @base', inherits: 'fdm_filament_pet', from: 'system',
        filament_id: 'GFG00', instantiation: 'false',
        filament_vendor: ['Bambu Lab'], filament_density: ['1.25'], impact_strength_z: ['13.6'],
        temperature_vitrification: ['55'], filament_cost: ['13.99'], fins_extrude_safe_temp: ['71'],
        filament_flow_ratio: ['0.95'],
        hot_plate_temp: ['70'], hot_plate_temp_initial_layer: ['70'],
        textured_plate_temp: ['70'], textured_plate_temp_initial_layer: ['70'],
        fan_min_speed: ['10'], fan_max_speed: ['40'],
      }));
      fs.writeFileSync(path.join(sysFil, 'Bambu PETG Basic @BBL A2L 0.4 nozzle.json'), JSON.stringify({
        type: 'filament', name: 'Bambu PETG Basic @BBL A2L 0.4 nozzle', inherits: 'Bambu PETG Basic @base',
        from: 'system', instantiation: 'true',
        filament_flow_ratio: ['0.94'], filament_max_volumetric_speed: ['13'],
        fan_min_speed: ['30'], fan_max_speed: ['50'],
        nozzle_temperature: ['245'], nozzle_temperature_initial_layer: ['245'],
        filament_retraction_length: ['0.4'], filament_z_hop_types: ['Spiral Lift'],
        filament_retraction_distances_when_cut: ['18'], filament_flush_temp_fast: ['245'],
      }));
      fs.writeFileSync(path.join(sysFil, 'Bambu PETG Basic @BBL P2S 0.4 nozzle.json'), JSON.stringify({
        type: 'filament', name: 'Bambu PETG Basic @BBL P2S 0.4 nozzle', inherits: 'Bambu PETG Basic @base',
        from: 'system', instantiation: 'true',
        filament_max_volumetric_speed: ['15'],
        fan_min_speed: ['30'], fan_max_speed: ['60'],
        nozzle_temperature: ['250'], nozzle_temperature_initial_layer: ['245'],
        filament_retraction_length: ['0.4'], filament_z_hop_types: ['Spiral Lift'],
        filament_retraction_distances_when_cut: ['10'], filament_flush_temp_fast: ['0'],
      }));
      fs.writeFileSync(path.join(usrFil, 'petg225测试.json'), JSON.stringify({
        from: 'User', name: 'petg225测试', inherits: 'Bambu PETG Basic @BBL A2L 0.4 nozzle',
        filament_settings_id: ['petg225测试'],
        nozzle_temperature: ['220'], nozzle_temperature_initial_layer: ['220'],
        nozzle_temperature_range_low: ['210'],
        textured_plate_temp: ['75'], textured_plate_temp_initial_layer: ['75'],
      }));

      const roots = [{ id: 'bambu', label: 'Bambu Studio', dir: mockBambu }];

      // 1) 列出本机用户预设并验证完整继承展开
      const userPresets = ws.listSlicerFilamentPresets({ roots });
      assert.strictEqual(userPresets.length, 1);
      assert.strictEqual(userPresets[0].name, 'petg225测试');
      assert.strictEqual(userPresets[0].filamentType, 'PETG');
      assert.strictEqual(userPresets[0].nozzleTemp, '220');
      assert.strictEqual(userPresets[0].bedTemp, '75');
      assert.strictEqual(userPresets[0].flowRatio, '0.94');
      assert.strictEqual(userPresets[0].filamentId, 'GFG00');
      assert.strictEqual(userPresets[0].rawFilamentProfile.impact_strength_z, '13.6');
      assert.strictEqual(userPresets[0].rawFilamentProfile.filament_adhesiveness_category, '300');
      assert.strictEqual(userPresets[0].rawFilamentProfile.filament_metal_stickiness, 'High');
      assert.strictEqual(userPresets[0].rawFilamentProfile.filament_density, '1.25');

      // 构造同机型（A2L）与跨机型（P2S）两份原 2 槽 PLA 3MF
      const makePla3mf = (filename, printerModel, settingsId) => {
        const p = path.join(tmp, filename);
        const zp = new AdmZip();
        zp.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
        zp.addFile('3D/3dmodel.model', Buffer.from('<model/>', 'utf8'));
        zp.addFile('Metadata/project_settings.config', Buffer.from(JSON.stringify({
          printer_model: printerModel,
          nozzle_diameter: ['0.4'],
          print_settings_id: '0.20mm Standard',
          filament_settings_id: [settingsId, settingsId],
          filament_ids: ['GFA00', 'GFA00'],
          inherits_group: ['', '', ''],
          filament_type: ['PLA', 'PLA'],
          filament_vendor: ['Bambu Lab', 'Bambu Lab'],
          filament_colour: ['#FFFFFF', '#000000'],
          impact_strength_z: ['13.8', '13.8'],
          filament_adhesiveness_category: ['100', '100'],
          filament_metal_stickiness: ['None', 'None'],
          filament_density: ['1.26', '1.26'],
          temperature_vitrification: ['45', '45'],
          filament_flow_ratio: ['0.98', '0.98'],
          filament_max_volumetric_speed: ['21', '21'],
          nozzle_temperature: ['220', '220'],
          nozzle_temperature_initial_layer: ['220', '220'],
          cool_plate_temp: ['35', '35'],
          hot_plate_temp: ['55', '55'],
          textured_plate_temp: ['55', '55'],
          fan_min_speed: ['100', '100'],
          fan_max_speed: ['100', '100'],
          counter_coef_2: ['0.0025', '0.0025'],
          different_settings_to_system: ['', 'filament_flow_ratio', ''],
        }), 'utf8'));
        zp.writeZip(p);
        return p;
      };
      const plaA2l = makePla3mf('file-a2l-pla.3mf', 'Bambu Lab A2L', 'Bambu PLA Basic @BBL A2L 0.4 nozzle');
      const plaP2s = makePla3mf('file-p2s-pla.3mf', 'Bambu Lab P2S', 'Bambu PLA Basic @BBL P2S');

      const matchedCard = await ws.create({
        kind: 'filament',
        name: 'petg225测试',
        brand: 'Bambu Lab',
        filamentType: 'PETG',
        nozzleTemp: '220',
        bedTemp: '75',
        flowRatio: '0.94',
        maxVolumetricSpeed: '13',
        pricePerKg: 13.99,
      });

      // 场景 1A：同机型（A2L 预设 -> A2L 模型）1:1 完整替换，0 橙色残留、无 * 号、补全 fins_extrude_safe_temp 等非核心键
      const rExact = await ws.applyFilamentTo3mf(matchedCard.id, plaA2l, { slotScope: 'first', slicerRoots: roots });
      assert.strictEqual(rExact.matchSource, 'slicer-user');
      assert.strictEqual(rExact.exactPresetMatch, true);
      assert.strictEqual(rExact.rebasedCrossPrinter, false);
      const cfgExact = JSON.parse(new AdmZip(rExact.outPath).readAsText('Metadata/project_settings.config'));
      assert.strictEqual(cfgExact.filament_settings_id[0], 'petg225测试');
      assert.strictEqual(cfgExact.filament_ids[0], 'GFG00', '应替换为 PETG 真实 filament_id');
      assert.strictEqual(cfgExact.inherits_group[1], 'Bambu PETG Basic @BBL A2L 0.4 nozzle');
      assert.strictEqual(cfgExact.filament_type[0], 'PETG');
      assert.strictEqual(cfgExact.impact_strength_z[0], '13.6');
      assert.strictEqual(cfgExact.filament_adhesiveness_category[0], '300');
      assert.strictEqual(cfgExact.filament_metal_stickiness[0], 'High');
      assert.strictEqual(cfgExact.filament_density[0], '1.25');
      assert.strictEqual(cfgExact.fins_extrude_safe_temp[0], '71', '必须全量写入 fins_extrude_safe_temp，绝不退回 0 标橙');
      assert.strictEqual(cfgExact.filament_flush_temp_fast[0], '245', '同机型必须保留 A2L 冲刷快速温度');
      assert.strictEqual(cfgExact.fan_min_speed[0], '30');
      assert.strictEqual(cfgExact.fan_max_speed[0], '50');
      assert.strictEqual(cfgExact.cool_plate_temp[0], '0');
      assert.strictEqual(cfgExact.textured_plate_temp[0], '75');
      assert.strictEqual(cfgExact.hot_plate_temp[0], '70');
      assert.strictEqual(cfgExact.different_settings_to_system[1], '', '同机型与本机预设一致时 diff 必须为空（无 * 号）');
      // 校验 2 号槽原 PLA 完好无损
      assert.strictEqual(cfgExact.filament_type[1], 'PLA');
      assert.strictEqual(cfgExact.impact_strength_z[1], '13.8');
      assert.strictEqual(cfgExact.filament_density[1], '1.26');
      assert.strictEqual(cfgExact.filament_ids[1], 'GFA00');

      // 场景 1B：跨机型（A2L 预设 -> P2S 模型）自动换用 P2S 原生 PETG 底座 + 仅叠加用户亲自改过的温度项
      const rRebase = await ws.applyFilamentTo3mf(matchedCard.id, plaP2s, { slotScope: 'first', slicerRoots: roots });
      assert.strictEqual(rRebase.matchSource, 'slicer-rebased');
      assert.strictEqual(rRebase.rebasedCrossPrinter, true);
      assert.strictEqual(rRebase.sourceModelTag, 'A2L');
      assert.strictEqual(rRebase.targetModelTag, 'P2S');
      const cfgRebase = JSON.parse(new AdmZip(rRebase.outPath).readAsText('Metadata/project_settings.config'));
      assert.strictEqual(cfgRebase.filament_settings_id[0], 'petg225测试');
      assert.strictEqual(cfgRebase.inherits_group[1], 'Bambu PETG Basic @BBL P2S 0.4 nozzle');
      assert.strictEqual(cfgRebase.filament_ids[0], 'GFG00');
      assert.strictEqual(cfgRebase.fins_extrude_safe_temp[0], '71', '跨机型必须补全 fins_extrude_safe_temp=71');
      assert.strictEqual(cfgRebase.filament_retraction_distances_when_cut[0], '10', '跨机型应保持 P2S 原生切料回抽 10mm 而非硬塞 A2L 18mm');
      assert.strictEqual(cfgRebase.filament_flush_temp_fast[0], '0', '跨机型应保持 P2S 原生快速冲刷 0');
      assert.strictEqual(cfgRebase.filament_max_volumetric_speed[0], '15', '用户未改体积速时应保留 P2S 原生 15');
      assert.strictEqual(cfgRebase.filament_flow_ratio[0], '0.95', '用户未改流量时应保留 P2S 原生 0.95');
      assert.strictEqual(cfgRebase.nozzle_temperature[0], '220', '用户手改喷嘴温度 220 必须生效');
      assert.strictEqual(cfgRebase.nozzle_temperature_range_low[0], '210', '用户手改最低温 210 必须生效');
      assert.strictEqual(cfgRebase.textured_plate_temp[0], '75', '用户手改纹理热床 75 必须生效');
      assert.strictEqual(cfgRebase.hot_plate_temp[0], '70', '光面热床未改应保持 70');
      assert.deepStrictEqual(
        rRebase.diffKeys.slice().sort(),
        ['nozzle_temperature', 'nozzle_temperature_initial_layer', 'nozzle_temperature_range_low', 'textured_plate_temp', 'textured_plate_temp_initial_layer'],
        '跨机型 diff 列表必须只有用户改动的温度项，0 多余标橙'
      );

      const plaSrc = plaP2s;

      // 场景 2：从 3MF 提取耗材卡应自动带出 rawFilamentProfile 快照，并在无本机切片软件的机器上仍完整替换（无 PLA 残留）
      const extracted = extractFrom3mf(rExact.outPath);
      assert.strictEqual(extracted.filaments[0].rawFilamentProfile.impact_strength_z, '13.6');
      assert.strictEqual(extracted.filaments[0].rawFilamentProfile.filament_adhesiveness_category, '300');
      const cloudCard = await ws.create({
        kind: 'filament',
        name: '云端分享PETG卡',
        brand: 'Bambu Lab',
        filamentType: 'PETG',
        nozzleTemp: '220',
        bedTemp: '75',
        flowRatio: '0.94',
        maxVolumetricSpeed: '13',
        rawFilamentProfile: extracted.filaments[0].rawFilamentProfile,
      });
      const rNoSlicer = await ws.applyFilamentTo3mf(cloudCard.id, plaSrc, { slotScope: 'first', slicerRoots: [] });
      assert.strictEqual(rNoSlicer.matchSource, 'builtin-material');
      const cfgCloud = JSON.parse(new AdmZip(rNoSlicer.outPath).readAsText('Metadata/project_settings.config'));
      assert.strictEqual(cfgCloud.filament_type[0], 'PETG');
      assert.strictEqual(cfgCloud.impact_strength_z[0], '13.6');
      assert.strictEqual(cfgCloud.filament_adhesiveness_category[0], '300');
      assert.strictEqual(cfgCloud.filament_metal_stickiness[0], 'High');
      assert.strictEqual(cfgCloud.filament_density[0], '1.25');
      assert.strictEqual(cfgCloud.fan_max_speed[0], '50');
      assert.strictEqual(cfgCloud.cool_plate_temp[0], '0');

      // 场景 3：纯手写无快照 PETG 耗材卡在无本机切片软件时，仍由内置 PETG 基准彻底洗掉 PLA 参数
      const handCard = await ws.create({
        kind: 'filament',
        name: '手写国产PETG',
        filamentType: 'PETG',
        nozzleTemp: '235',
        bedTemp: '75',
      });
      const rBuiltin = await ws.applyFilamentTo3mf(handCard.id, plaSrc, { slotScope: 'first', slicerRoots: [] });
      const cfgBuilt = JSON.parse(new AdmZip(rBuiltin.outPath).readAsText('Metadata/project_settings.config'));
      assert.strictEqual(cfgBuilt.filament_type[0], 'PETG');
      assert.strictEqual(cfgBuilt.impact_strength_z[0], '13.6');
      assert.strictEqual(cfgBuilt.filament_adhesiveness_category[0], '300');
      assert.strictEqual(cfgBuilt.filament_metal_stickiness[0], 'High');
      assert.strictEqual(cfgBuilt.fan_max_speed[0], '60');
      assert.strictEqual(cfgBuilt.cool_plate_temp[0], '0');
      assert.strictEqual(cfgBuilt.nozzle_temperature[0], '235');
      assert.strictEqual(cfgBuilt.textured_plate_temp[0], '75');
    });

    await test('封面图调整：coverFit / coverScale / coverX / coverY 默认值、持久化与边界裁剪', async () => {
      const ws = new WorkshopService({ dataDir: path.join(tmp, 'data-cover-frame') });
      await ws.init();
      const defCard = await ws.create({ kind: 'filament', name: '默认封面' });
      assert.strictEqual(defCard.cardStyle.coverFit, 'cover');
      assert.strictEqual(defCard.cardStyle.coverScale, 1);
      assert.strictEqual(defCard.cardStyle.coverX, 0);
      assert.strictEqual(defCard.cardStyle.coverY, 0);

      const updated = await ws.update(defCard.id, {
        cardStyle: { layout: 'classic', accent: '#4f46e5', coverFit: 'contain', coverScale: 1.85, coverX: -12.5, coverY: 20 },
      });
      assert.strictEqual(updated.cardStyle.coverFit, 'contain');
      assert.strictEqual(updated.cardStyle.coverScale, 1.85);
      assert.strictEqual(updated.cardStyle.coverX, -12.5);
      assert.strictEqual(updated.cardStyle.coverY, 20);

      const clamped = await ws.update(defCard.id, {
        cardStyle: { coverFit: 'stretch', coverScale: 99, coverX: -999, coverY: 999 },
      });
      assert.strictEqual(clamped.cardStyle.coverFit, 'cover');
      assert.strictEqual(clamped.cardStyle.coverScale, 3);
      assert.strictEqual(clamped.cardStyle.coverX, -100);
      assert.strictEqual(clamped.cardStyle.coverY, 100);
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  console.log(`\n打印工坊测试：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();
