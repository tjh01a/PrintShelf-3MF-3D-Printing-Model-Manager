'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const modelstep = require('../src/core/modelstep');
const utils = require('../src/core/utils');
const Store = require('../src/core/store');
const Library = require('../src/core/library');
const Thumbs = require('../src/core/thumbs');
const Scanner = require('../src/core/scanner');
const nlquery = require('../src/core/nlquery');

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok ', name);
  } catch (e) {
    console.error('  FAIL', name, e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
}

// 最小合法 ISO-10303-21 AP214 实心长方体 (20 × 15 × 10 mm)
const SAMPLE_STEP_BOX = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('PrintShelf Test Box'),'2;1');
FILE_NAME('Bracket_20x15x10.stp','2026-12-30T10:00:00',('Craftsman'),('PrintShelf'),'OpenCASCADE','SolidWorks 2025','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));
ENDSEC;
DATA;
#10=APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#11);
#11=APPLICATION_CONTEXT('core data for automotive mechanical design processes');
#12=PRODUCT_CONTEXT('',#11,'mechanical');
#13=PRODUCT('TestBracket','TestBracket','',(#12));
#14=PRODUCT_DEFINITION_FORMATION('',$,#13);
#15=PRODUCT_DEFINITION_CONTEXT('part definition',#11,'design');
#16=PRODUCT_DEFINITION('design','',#14,#15);
#17=PRODUCT_DEFINITION_SHAPE('','',#16);
#18=SHAPE_DEFINITION_REPRESENTATION(#17,#19);
#19=ADVANCED_BREP_SHAPE_REPRESENTATION('TestBracket',(#20,#21),#22);
#20=AXIS2_PLACEMENT_3D('',#23,#24,#25);
#21=MANIFOLD_SOLID_BREP('BracketBody',#26);
#22=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#27))GLOBAL_UNIT_ASSIGNED_CONTEXT((#28,#29,#30))REPRESENTATION_CONTEXT('Context3D','3D Context'));
#23=CARTESIAN_POINT('',(0.,0.,0.));
#24=DIRECTION('',(0.,0.,1.));
#25=DIRECTION('',(1.,0.,0.));
#27=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-07),#28,'distance_accuracy_value','');
#28=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#29=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));
#30=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());
#26=CLOSED_SHELL('',(#101,#102,#103,#104,#105,#106));
#40=CARTESIAN_POINT('',(0.,0.,0.));
#41=CARTESIAN_POINT('',(20.,0.,0.));
#42=CARTESIAN_POINT('',(20.,15.,0.));
#43=CARTESIAN_POINT('',(0.,15.,0.));
#44=CARTESIAN_POINT('',(0.,0.,10.));
#45=CARTESIAN_POINT('',(20.,0.,10.));
#46=CARTESIAN_POINT('',(20.,15.,10.));
#47=CARTESIAN_POINT('',(0.,15.,10.));
#50=VERTEX_POINT('',#40);
#51=VERTEX_POINT('',#41);
#52=VERTEX_POINT('',#42);
#53=VERTEX_POINT('',#43);
#54=VERTEX_POINT('',#44);
#55=VERTEX_POINT('',#45);
#56=VERTEX_POINT('',#46);
#57=VERTEX_POINT('',#47);
#60=DIRECTION('',(1.,0.,0.));
#61=DIRECTION('',(0.,1.,0.));
#62=DIRECTION('',(0.,0.,1.));
#63=DIRECTION('',(-1.,0.,0.));
#64=DIRECTION('',(0.,-1.,0.));
#65=DIRECTION('',(0.,0.,-1.));
#70=VECTOR('',#60,1.);
#71=VECTOR('',#61,1.);
#72=VECTOR('',#62,1.);
#80=LINE('',#40,#70);
#81=LINE('',#41,#71);
#82=LINE('',#43,#70);
#83=LINE('',#40,#71);
#84=LINE('',#44,#70);
#85=LINE('',#45,#71);
#86=LINE('',#47,#70);
#87=LINE('',#44,#71);
#88=LINE('',#40,#72);
#89=LINE('',#41,#72);
#90=LINE('',#42,#72);
#91=LINE('',#43,#72);
#110=EDGE_CURVE('',#50,#51,#80,.T.);
#111=EDGE_CURVE('',#51,#52,#81,.T.);
#112=EDGE_CURVE('',#53,#52,#82,.T.);
#113=EDGE_CURVE('',#50,#53,#83,.T.);
#114=EDGE_CURVE('',#54,#55,#84,.T.);
#115=EDGE_CURVE('',#55,#56,#85,.T.);
#116=EDGE_CURVE('',#57,#56,#86,.T.);
#117=EDGE_CURVE('',#54,#57,#87,.T.);
#118=EDGE_CURVE('',#50,#54,#88,.T.);
#119=EDGE_CURVE('',#51,#55,#89,.T.);
#120=EDGE_CURVE('',#52,#56,#90,.T.);
#121=EDGE_CURVE('',#53,#57,#91,.T.);
#130=ORIENTED_EDGE('',*,*,#110,.F.);
#131=ORIENTED_EDGE('',*,*,#113,.T.);
#132=ORIENTED_EDGE('',*,*,#112,.T.);
#133=ORIENTED_EDGE('',*,*,#111,.F.);
#134=EDGE_LOOP('',(#130,#131,#132,#133));
#135=FACE_OUTER_BOUND('',#134,.T.);
#136=AXIS2_PLACEMENT_3D('',#40,#65,#60);
#137=PLANE('',#136);
#101=ADVANCED_FACE('',(#135),#137,.T.);
#140=ORIENTED_EDGE('',*,*,#114,.T.);
#141=ORIENTED_EDGE('',*,*,#115,.T.);
#142=ORIENTED_EDGE('',*,*,#116,.F.);
#143=ORIENTED_EDGE('',*,*,#117,.F.);
#144=EDGE_LOOP('',(#140,#141,#142,#143));
#145=FACE_OUTER_BOUND('',#144,.T.);
#146=AXIS2_PLACEMENT_3D('',#44,#62,#60);
#147=PLANE('',#146);
#102=ADVANCED_FACE('',(#145),#147,.T.);
#150=ORIENTED_EDGE('',*,*,#110,.T.);
#151=ORIENTED_EDGE('',*,*,#119,.T.);
#152=ORIENTED_EDGE('',*,*,#114,.F.);
#153=ORIENTED_EDGE('',*,*,#118,.F.);
#154=EDGE_LOOP('',(#150,#151,#152,#153));
#155=FACE_OUTER_BOUND('',#154,.T.);
#156=AXIS2_PLACEMENT_3D('',#40,#64,#60);
#157=PLANE('',#156);
#103=ADVANCED_FACE('',(#155),#157,.T.);
#160=ORIENTED_EDGE('',*,*,#111,.T.);
#161=ORIENTED_EDGE('',*,*,#120,.T.);
#162=ORIENTED_EDGE('',*,*,#115,.F.);
#163=ORIENTED_EDGE('',*,*,#119,.F.);
#164=EDGE_LOOP('',(#160,#161,#162,#163));
#165=FACE_OUTER_BOUND('',#164,.T.);
#166=AXIS2_PLACEMENT_3D('',#41,#60,#61);
#167=PLANE('',#166);
#104=ADVANCED_FACE('',(#165),#167,.T.);
#170=ORIENTED_EDGE('',*,*,#112,.F.);
#171=ORIENTED_EDGE('',*,*,#121,.T.);
#172=ORIENTED_EDGE('',*,*,#116,.T.);
#173=ORIENTED_EDGE('',*,*,#120,.F.);
#174=EDGE_LOOP('',(#170,#171,#172,#173));
#175=FACE_OUTER_BOUND('',#174,.T.);
#176=AXIS2_PLACEMENT_3D('',#43,#61,#63);
#177=PLANE('',#176);
#105=ADVANCED_FACE('',(#175),#177,.T.);
#180=ORIENTED_EDGE('',*,*,#113,.F.);
#181=ORIENTED_EDGE('',*,*,#118,.T.);
#182=ORIENTED_EDGE('',*,*,#117,.T.);
#183=ORIENTED_EDGE('',*,*,#121,.F.);
#184=EDGE_LOOP('',(#180,#181,#182,#183));
#185=FACE_OUTER_BOUND('',#184,.T.);
#186=AXIS2_PLACEMENT_3D('',#40,#63,#64);
#187=PLANE('',#186);
#106=ADVANCED_FACE('',(#185),#187,.T.);
ENDSEC;
END-ISO-10303-21;
`;

(async () => {
  await ok('utils 识别 .stp / .step 文件与格式', () => {
    assert.strictEqual(utils.isModelStep('part.stp'), true);
    assert.strictEqual(utils.isModelStep('part.STEP'), true);
    assert.strictEqual(utils.isModelStep('part.stl'), false);
    assert.strictEqual(utils.isModelFile('part.stp'), true);
    assert.strictEqual(utils.isModelFile('part.step'), true);
    assert.strictEqual(utils.isModelFile('part.stp', { includeStep: false }), false);
    assert.strictEqual(utils.modelFormatOf('part.stp'), 'step');
    assert.strictEqual(utils.modelFormatOf('part.step'), 'step');
    assert.strictEqual(utils.similarNameKey('Bracket (2).stp'), utils.similarNameKey('Bracket.step'));
  });

  await ok('nlquery 识别 stp / step / glb 格式关键词', () => {
    const q1 = nlquery.parseNL('支架 stp');
    assert.strictEqual(q1.query.format, 'step');
    const q2 = nlquery.parseNL('齿轮 step');
    assert.strictEqual(q2.query.format, 'step');
    const q3 = nlquery.parseNL('手办 glb');
    assert.strictEqual(q3.query.format, 'glb');
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'printshelf-step-'));
  try {
    const stpPath = path.join(tmp, 'bracket.stp');
    const badPath = path.join(tmp, 'corrupt.step');
    fs.writeFileSync(stpPath, SAMPLE_STEP_BOX, 'utf8');
    fs.writeFileSync(badPath, 'NOT A VALID STEP FILE AT ALL, JUST RANDOM TEXT 1234567890', 'utf8');

    await ok('parseStep 解析 AP214 实体、元信息、包围盒并生成 3D PNG 缩略图', async () => {
      const r = await modelstep.parseStep(stpPath, { withThumbnail: true, withMeta: true });
      assert.strictEqual(r.ok, true, r.error);
      assert.strictEqual(r.meta.format, 'step');
      assert.strictEqual(r.meta.title, 'Bracket_20x15x10');
      assert.strictEqual(r.meta.designer, 'Craftsman');
      assert.strictEqual(r.meta.cadSoftware, 'SolidWorks 2025');
      assert.ok(r.meta.objectCount >= 1);
      assert.ok(r.meta.triangleCount >= 12);
      assert.deepStrictEqual(r.meta.bboxMm, [20, 15, 10]);
      assert.ok(r.thumbnail && Buffer.isBuffer(r.thumbnail.data) && r.thumbnail.data.length > 100);
      assert.strictEqual(r.thumbnail.entry, 'step-render.png');
      assert.strictEqual(r.thumbnail.mime, 'image/png');
      assert.strictEqual(r.thumbnail.data.subarray(1, 4).toString('ascii'), 'PNG');
    });

    await ok('parseStep 对非法 STEP 文件安全失败不抛异常', async () => {
      const r = await modelstep.parseStep(badPath, { withThumbnail: true });
      assert.strictEqual(r.ok, false);
      assert.ok(/ISO-10303-21/.test(r.error));
      assert.strictEqual(r.thumbnail, null);
    });

    await ok('Library stats() / query() 独立统计筛选 STEP，重命名保留原 .stp/.step 后缀', async () => {
      const dataDir = path.join(tmp, 'lib-data');
      const store = new Store({ dataDir });
      await store.init();
      const lib = new Library({ store });
      const renameFileSrc = path.join(tmp, 'orig_part.stp');
      fs.writeFileSync(renameFileSrc, SAMPLE_STEP_BOX, 'utf8');

      await store.updateLibrary((l) => {
        l.models.m1 = { id: 'm1', path: path.join(tmp, 'a.3mf'), fileName: 'a.3mf', format: '3mf', size: 100, status: 'ok', printStatus: 'unprinted', createdAt: 1 };
        l.models.s1 = { id: 's1', path: renameFileSrc, fileName: 'orig_part.stp', ext: 'stp', format: 'step', size: 300, status: 'ok', printStatus: 'unprinted', createdAt: 2 };
      }, 'seed');

      const st = lib.stats();
      assert.strictEqual(st.total, 1);
      assert.strictEqual(st.stepCount, 1);
      assert.strictEqual(st.stepSize, 300);

      const qAll = lib.query({ smart: 'all' });
      assert.strictEqual(qAll.items.length, 1);
      assert.strictEqual(qAll.items[0].id, 'm1');

      const qStep = lib.query({ smart: 'all', format: 'step' });
      assert.strictEqual(qStep.items.length, 1);
      assert.strictEqual(qStep.items[0].id, 's1');

      const qStpAlias = lib.query({ smart: 'all', format: 'stp' });
      assert.strictEqual(qStpAlias.items.length, 1);

      const renamed = await lib.renameFile('s1', 'renamed_part');
      assert.strictEqual(renamed.fileName, 'renamed_part.stp');
      assert.strictEqual(renamed.ext, 'stp');
      assert.strictEqual(renamed.format, 'step');
      assert.strictEqual(fs.existsSync(path.join(tmp, 'renamed_part.stp')), true);
    });

    await ok('Store.init() 升级迁移默认隐藏待打印/已完成/收藏/重复文件，并保留用户手动修改', async () => {
      const dataDir = path.join(tmp, 'store-mig');
      fs.mkdirSync(dataDir, { recursive: true });
      // 模拟老版本 settings.json（没有 statsHiddenMigrated）
      fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
        ui: { theme: 'dark', showStats: true },
      }, null, 2));

      const s1 = new Store({ dataDir });
      await s1.init();
      const ui1 = s1.getSettings().ui;
      assert.strictEqual(ui1.statsHiddenMigrated, true);
      assert.strictEqual(ui1.statsHidden.queued, true);
      assert.strictEqual(ui1.statsHidden.printed, true);
      assert.strictEqual(ui1.statsHidden.favorites, true);
      assert.strictEqual(ui1.statsHidden.duplicates, true);
      assert.strictEqual(ui1.statsHidden.step, false);

      // 用户手动重新打开「收藏」并重启，不能被默认值覆盖回去
      await s1.updateSettings({ ui: { statsHidden: Object.assign({}, ui1.statsHidden, { favorites: false }) } });
      const s2 = new Store({ dataDir });
      await s2.init();
      const ui2 = s2.getSettings().ui;
      assert.strictEqual(ui2.statsHidden.favorites, false);
      assert.strictEqual(ui2.statsHidden.queued, true);
    });

    await ok('Scanner 端到端扫描包含 .stp 文件的目录并落盘缩略图', async () => {
      const dataDir = path.join(tmp, 'scan-data');
      const scanDir = path.join(tmp, 'scan-models');
      fs.mkdirSync(scanDir, { recursive: true });
      fs.writeFileSync(path.join(scanDir, 'fixture_box.stp'), SAMPLE_STEP_BOX, 'utf8');

      const store = new Store({ dataDir });
      await store.init();
      await store.updateSettings({ folders: [{ id: 'f1', path: scanDir, enabled: true }] });
      const thumbs = new Thumbs({ dir: path.join(dataDir, 'thumbs') });
      const scanner = new Scanner({ store, thumbs });
      try {
        const rep = await scanner.scanAll();
        assert.strictEqual(rep.added, 1);
        const lib = new Library({ store });
        assert.strictEqual(lib.stats().stepCount, 1);
        const items = lib.query({ smart: 'all', format: 'step' }).items;
        assert.strictEqual(items.length, 1);
        assert.strictEqual(items[0].format, 'step');
        assert.ok(items[0].thumbnail && items[0].thumbnail.endsWith('.png'));
      } finally {
        if (scanner._parsePool) { try { scanner._parsePool.destroy(); } catch (_) {} }
      }
    });

    console.log(`\nSTEP tests: ${passed} passed`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
})();
