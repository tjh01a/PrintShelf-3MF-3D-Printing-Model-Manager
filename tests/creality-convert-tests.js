'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const corePaths = require('../src/core/paths');
const CrealityConverter = require('../src/core/creality-convert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'printshelf-creality-'));
corePaths.setDataDir(path.join(tmp, 'data'));

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok ', name);
  } catch (e) {
    console.error('  FAIL', name, e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
}

try {
  const conv = new CrealityConverter();

  // 1. 构造模拟 MakerWorld 拓竹 3MF
  const bambuPath = path.join(tmp, 'bambu-multicolor.3mf');
  const z1 = new AdmZip();
  z1.addFile('3D/Objects/model.model', Buffer.from('<model/>', 'utf8'));
  z1.addFile('Metadata/model_settings.config', Buffer.from('<config><object id="1"/></config>', 'utf8'));
  z1.addFile('Metadata/project_settings.config', Buffer.from(JSON.stringify({
    from: 'BambuStudio',
    printer_model: 'Bambu Lab A1',
    printer_settings_id: 'Bambu Lab A1 0.4 nozzle',
    inherits: 'Bambu Lab A1 0.4 nozzle',
    machine_start_gcode: 'G28\nM104 S220',
    printable_area: ['0x0', '256x0', '256x256', '0x256'],
    machine_max_speed_x: ['500', '200'],
    filament_colour: ['#FF0000', '#FFFFFF'],
    filament_type: ['PLA', 'PLA'],
    prime_tower_width: '35',
  }, null, 2), 'utf8'));
  z1.writeZip(bambuPath);
  const srcStatBefore = fs.statSync(bambuPath);

  let firstRes = null;
  ok('拓竹 3MF 自动转为默认 SPARKX i7 并保留多色/模型文件', () => {
    firstRes = conv.convert(bambuPath);
    assert.strictEqual(firstRes.stripped, true);
    assert.strictEqual(firstRes.native, false);
    assert.strictEqual(firstRes.cached, false);
    assert.strictEqual(firstRes.machine, 'SPARKX i7 0.4 nozzle');
    assert.ok(fs.existsSync(firstRes.outPath));
    assert.notStrictEqual(firstRes.outPath, bambuPath);

    const outZip = new AdmZip(firstRes.outPath);
    assert.ok(outZip.getEntry('3D/Objects/model.model'));
    assert.ok(outZip.getEntry('Metadata/model_settings.config'));
    assert.ok(outZip.getEntry('Metadata/creality.config'));
    const cfg = JSON.parse(outZip.getEntry('Metadata/project_settings.config').getData().toString('utf8'));
    assert.strictEqual(cfg.printer_model, 'SPARKX i7');
    assert.strictEqual(cfg.printer_settings_id, 'SPARKX i7 0.4 nozzle');
    assert.deepStrictEqual(cfg.printable_area, ['0x0', '260x0', '260x260', '0x260']);
    assert.strictEqual(cfg.printable_height, '255');
    assert.strictEqual(cfg.machine_start_gcode, undefined);
    assert.strictEqual(cfg.machine_max_speed_x, undefined);
    assert.deepStrictEqual(cfg.filament_colour, ['#FF0000', '#FFFFFF']);
    assert.deepStrictEqual(cfg.filament_type, ['PLA', 'PLA']);
    assert.strictEqual(cfg.prime_tower_width, '35');
  });

  ok('原文件绝对不被改动', () => {
    const after = fs.statSync(bambuPath);
    assert.strictEqual(after.size, srcStatBefore.size);
    assert.strictEqual(after.mtimeMs, srcStatBefore.mtimeMs);
  });

  ok('二次调用命中缓存（不重复生成）', () => {
    const second = conv.convert(bambuPath);
    assert.strictEqual(second.cached, true);
    assert.strictEqual(second.stripped, true);
    assert.strictEqual(second.outPath, firstRes.outPath);
  });

  // 2. 已是 Creality 3MF（带 Metadata/creality.config）直接返回原路径
  const crealityPath = path.join(tmp, 'creality-native.3mf');
  const z2 = new AdmZip();
  z2.addFile('3D/Objects/model.model', Buffer.from('<model/>', 'utf8'));
  z2.addFile('Metadata/creality.config', Buffer.from('<config/>', 'utf8'));
  z2.addFile('Metadata/project_settings.config', Buffer.from(JSON.stringify({
    printer_model: 'SPARKX i7',
    filament_colour: ['#00FF00'],
  }), 'utf8'));
  z2.writeZip(crealityPath);

  ok('已是 Creality 3MF 跳过转换直接返回原路径', () => {
    const r = conv.convert(crealityPath);
    assert.strictEqual(r.native, true);
    assert.strictEqual(r.stripped, false);
    assert.strictEqual(r.outPath, crealityPath);
  });

  // 3. 若本机存在用户提供的真实样本，直接实测转换
  const realBambu = 'e:\\下载\\拓竹a1立方体测试.3mf';
  if (fs.existsSync(realBambu)) {
    ok('实测真实样本「拓竹a1立方体测试.3mf」→ SPARKX i7 0.4 nozzle', () => {
      const r = conv.convert(realBambu);
      assert.strictEqual(r.stripped, true);
      const outZip = new AdmZip(r.outPath);
      const cfg = JSON.parse(outZip.getEntry('Metadata/project_settings.config').getData().toString('utf8'));
      assert.strictEqual(cfg.printer_model, 'SPARKX i7');
      assert.strictEqual(cfg.printer_settings_id, 'SPARKX i7 0.4 nozzle');
      assert.deepStrictEqual(cfg.filament_colour, ['#EAECEB', '#0086D6', '#000000', '#000000']);
      assert.ok(outZip.getEntry('3D/3dmodel.model'));
      assert.ok(outZip.getEntry('Metadata/creality.config'));
    });
  }

  console.log(`\nCreality convert tests: ${passed} passed`);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}
