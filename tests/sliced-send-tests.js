'use strict';
/**
 * 切片文件一键发送到打印机单测（纯 Node，无需 Electron）。
 * 运行：node tests/sliced-send-tests.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const BambuAdapter = require('../src/core/adapters/bambu');
const PrinterService = require('../src/core/printers');
const SlicedService = require('../src/core/sliced');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (err) {
    failures.push({ name, error: err });
    console.log('  FAIL ' + name + ' :: ' + (err && err.message ? err.message : String(err)));
  }
}
function ok(v, msg) { if (!v) throw new Error(msg || '断言失败'); }
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + '：' + JSON.stringify(a) + ' !== ' + JSON.stringify(b));
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-sliced-send-'));
  try {
    console.log('\n[1] 拓竹多盘 / 纯 G-code 报文构造');
    await test('buildStartPayload：多盘 .gcode.3mf 携带正确 plateIndex 与 md5', () => {
      const p = BambuAdapter.buildStartPayload('benchy.gcode.3mf', {
        plateIndex: 3, md5: 'deadbeef', useAms: true, amsMapping: [1, 2], sequenceId: '100',
      });
      eq(p.print.command, 'project_file');
      eq(p.print.param, 'Metadata/plate_3.gcode');
      eq(p.print.md5, 'deadbeef');
      eq(p.print.use_ams, true);
      eq(p.print.ams_mapping2.length, 2);
      eq(p.print.ams_mapping2[1].slot_id, 2);
    });

    await test('buildStartPayload：纯 .gcode 构造 gcode_file 指令', () => {
      const p = BambuAdapter.buildStartPayload('test.gcode', { isGcode: true, sequenceId: '200' });
      eq(p.print.command, 'gcode_file');
      eq(p.print.param, 'test.gcode');
    });

    console.log('\n[2] 快造 / Moonraker 多盘 .gcode.3mf 自动抽盘与清理');
    await test('_extractPlateGcode 精准抽出第 2 盘且 cleanup 删除临时目录', () => {
      const zipPath = path.join(tmp, 'multi.gcode.3mf');
      const zip = new AdmZip();
      zip.addFile('Metadata/plate_1.gcode', Buffer.from('; plate 1\nG28\n', 'utf8'));
      zip.addFile('Metadata/plate_2.gcode', Buffer.from('; plate 2\nG28\nM104 S210\n', 'utf8'));
      zip.writeZip(zipPath);

      const ex = PrinterService.prototype._extractPlateGcode(zipPath, 2);
      eq(ex.remoteName, 'multi_p2.gcode');
      ok(fs.existsSync(ex.tmpPath), '临时抽出的 .gcode 必须存在');
      ok(fs.readFileSync(ex.tmpPath, 'utf8').includes('; plate 2'), '内容应为第 2 盘');
      ex.cleanup();
      ok(!fs.existsSync(ex.tmpPath), 'cleanup 后临时文件必须被清理');
    });

    console.log('\n[3] 品牌兼容性判定与发送历史落盘');
    await test('checkPrinterCompatibility：匹配 / 差异 / 通用切片器', () => {
      const c1 = SlicedService.checkPrinterCompatibility({ slicer: 'bambu' }, { kind: 'bambu' });
      eq(c1.level, 'match'); eq(c1.compatible, true);

      const c2 = SlicedService.checkPrinterCompatibility({ slicer: 'bambu' }, { kind: 'snapmaker' });
      eq(c2.level, 'mismatch'); eq(c2.compatible, false);

      const c3 = SlicedService.checkPrinterCompatibility({ slicer: 'snapmaker' }, { kind: 'snapmaker' });
      eq(c3.level, 'match'); eq(c3.compatible, true);

      const c4 = SlicedService.checkPrinterCompatibility({ slicer: 'snapmaker' }, { kind: 'bambu' });
      eq(c4.level, 'mismatch'); eq(c4.compatible, false);

      const c5 = SlicedService.checkPrinterCompatibility({ slicer: 'orca' }, { kind: 'snapmaker' });
      eq(c5.level, 'unknown'); eq(c5.compatible, true);
    });

    await test('SlicedService.recordSent 落盘 lastSentAt / lastPrinterId / lastPrinterName', async () => {
      const slicedFile = path.join(tmp, 'sliced.json');
      const thumbDir = path.join(tmp, 'thumbs');
      const gfile = path.join(tmp, 'demo.gcode');
      fs.writeFileSync(gfile, '; BambuStudio 02.09.01.70\nG28\n', 'utf8');
      const svc = new SlicedService({ file: slicedFile, thumbDir });
      await svc.init();
      await svc.importFiles([gfile]);
      const list = svc.list().items;
      eq(list.length, 1);
      const updated = await svc.recordSent(list[0].id, 'pr_1', '拓竹 A1');
      ok(updated.lastSentAt > 0);
      eq(updated.lastPrinterId, 'pr_1');
      eq(updated.lastPrinterName, '拓竹 A1');
      await svc.flush();
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n' + '='.repeat(60));
  console.log('切片一键发送：' + passed + ' 通过 / ' + failures.length + ' 失败');
  if (failures.length) {
    for (const f of failures) console.log('  ✗ ' + f.name + ' :: ' + f.error.message);
    process.exitCode = 1;
  }
})();
