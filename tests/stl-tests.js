'use strict';
/**
 * STL 原生识别与纯 Node 3D 缩略图单测（纯 Node，无需 Electron）。
 * 运行：node tests/stl-tests.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const utils = require('../src/core/utils');
const modelstl = require('../src/core/modelstl');
const { renderStlThumbnail } = require('../src/core/stl-thumb');
const quarantine = require('../src/core/quarantine');
const shapeprint = require('../src/core/shapeprint');
const { parseNL } = require('../src/core/nlquery');
const Store = require('../src/core/store');
const ThumbnailService = require('../src/core/thumbs');
const Scanner = require('../src/core/scanner');
const LibraryService = require('../src/core/library');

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

/** 20×20×20 mm 立方体（12 个外向三角面） */
function cubeTriangles(size = 20) {
  const s = size;
  const V = [
    [0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0],
    [0, 0, s], [s, 0, s], [s, s, s], [0, s, s],
  ];
  const F = [
    [0, 2, 1], [0, 3, 2], // z=0
    [4, 5, 6], [4, 6, 7], // z=s
    [0, 1, 5], [0, 5, 4], // y=0
    [2, 3, 7], [2, 7, 6], // y=s
    [0, 4, 7], [0, 7, 3], // x=0
    [1, 2, 6], [1, 6, 5], // x=s
  ];
  return { V, F };
}

function makeBinaryStl(headerText = 'PrintShelf test cube', size = 20) {
  const { V, F } = cubeTriangles(size);
  const buf = Buffer.alloc(84 + F.length * 50);
  buf.write(headerText.slice(0, 79), 0, 'utf8');
  buf.writeUInt32LE(F.length, 80);
  F.forEach((tri, i) => {
    const off = 84 + i * 50;
    // normal 留 0（测试渲染器不依赖文件法线）
    for (let k = 0; k < 3; k++) {
      const p = V[tri[k]];
      buf.writeFloatLE(p[0], off + 12 + k * 12);
      buf.writeFloatLE(p[1], off + 16 + k * 12);
      buf.writeFloatLE(p[2], off + 20 + k * 12);
    }
  });
  return buf;
}

function makeAsciiStl(name = 'ascii_cube', size = 20) {
  const { V, F } = cubeTriangles(size);
  const lines = ['solid ' + name];
  for (const tri of F) {
    lines.push('  facet normal 0 0 0');
    lines.push('    outer loop');
    for (const vi of tri) {
      const p = V[vi];
      lines.push('      vertex ' + p[0] + ' ' + p[1] + ' ' + p[2]);
    }
    lines.push('    endloop');
    lines.push('  endfacet');
  }
  lines.push('endsolid ' + name);
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

function makeCube3mf(filePath, size = 20) {
  const { V, F } = cubeTriangles(size);
  const vs = V.map((p) => `<vertex x="${p[0]}" y="${p[1]}" z="${p[2]}"/>`).join('');
  const fsXml = F.map((t) => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('');
  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="1" type="model"><mesh><vertices>${vs}</vertices><triangles>${fsXml}</triangles></mesh></object></resources>
  <build><item objectid="1"/></build>
</model>`;
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from('<Relationships/>', 'utf8'));
  zip.addFile('3D/3dmodel.model', Buffer.from(modelXml, 'utf8'));
  zip.writeZip(filePath);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-stl-test-'));
  const prevDataDir = process.env.PRINTSHELF_DATA_DIR;
  try {
    const binFile = path.join(tmp, 'cube-bin.stl');
    const solidBinFile = path.join(tmp, 'cube-solid-header.stl');
    const asciiFile = path.join(tmp, 'cube-ascii.stl');
    const badFile = path.join(tmp, 'broken.stl');
    const cube3mf = path.join(tmp, 'cube-ref.3mf');
    fs.writeFileSync(binFile, makeBinaryStl('Exported by Blender', 20));
    fs.writeFileSync(solidBinFile, makeBinaryStl('solid tricky binary header', 20));
    fs.writeFileSync(asciiFile, makeAsciiStl('test_ascii', 20));
    fs.writeFileSync(badFile, Buffer.from('not a valid stl file at all', 'utf8'));
    makeCube3mf(cube3mf, 20);

    console.log('\n[1] 路径判定与解析');
    await test('utils.isModelStl / isModelFile / modelFormatOf 判定正确', () => {
      eq(utils.isModelStl('a/b/foo.STL'), true);
      eq(utils.isModelStl('a/b/foo.3mf'), false);
      eq(utils.isModelFile('foo.stl'), true);
      eq(utils.isModelFile('foo.stl', { includeStl: false }), false);
      eq(utils.isModelFile('foo.gcode.3mf'), false);
      eq(utils.modelFormatOf('foo.stl'), 'stl');
      eq(utils.modelFormatOf('foo.3mf'), '3mf');
    });

    await test('Binary STL 解析：面数 / 包围盒 / 体积 / PNG 缩略图', async () => {
      const r = await modelstl.parseStl(binFile);
      eq(r.ok, true, '应解析成功');
      eq(r.meta.format, 'stl');
      eq(r.meta.stlKind, 'binary');
      eq(r.meta.triangleCount, 12);
      eq(r.meta.bboxMm.join(','), '20,20,20');
      ok(Math.abs(r.meta.volumeMm3 - 8000) < 1, '立方体体积应约 8000 mm³，实际 ' + r.meta.volumeMm3);
      ok(r.thumbnail && Buffer.isBuffer(r.thumbnail.data), '应生成 PNG Buffer');
      eq(r.thumbnail.data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG 魔数');
      eq(r.thumbnail.data.readUInt32BE(16), 320, 'PNG 宽 320');
      eq(r.thumbnail.data.readUInt32BE(20), 240, 'PNG 高 240');
      ok(r.thumbnail.data.length > 1500, '渲染图不应为空白纯色');
    });

    await test('solid 开头 Binary STL 不被误判为 ASCII', async () => {
      const r = await modelstl.parseStl(solidBinFile);
      eq(r.ok, true);
      eq(r.meta.stlKind, 'binary', '必须识别为 binary');
      eq(r.meta.triangleCount, 12);
    });

    await test('ASCII STL 解析：面数 / 包围盒 / 体积 / 缩略图', async () => {
      const r = await modelstl.parseStl(asciiFile);
      eq(r.ok, true);
      eq(r.meta.stlKind, 'ascii');
      eq(r.meta.stlHeader, 'test_ascii');
      eq(r.meta.triangleCount, 12);
      eq(r.meta.bboxMm.join(','), '20,20,20');
      ok(Math.abs(r.meta.volumeMm3 - 8000) < 1);
      ok(r.thumbnail && r.thumbnail.data.length > 1500);
    });

    await test('损坏 STL 收敛为 ok:false 且正确归类', async () => {
      const r = await modelstl.parseStl(badFile);
      eq(r.ok, false);
      const kind = quarantine.brokenKindOf(r, badFile);
      ok(kind && kind !== 'not-3mf', '坏 STL 不应误标为 not-3mf，实际 ' + kind);
    });

    console.log('\n[2] 跨格式几何指纹（STL ↔ 3MF）与自然语言搜索');
    await test('同形状 STL 与 3MF 的 shapeprint 距离判定为同一模型', () => {
      const fpStl = shapeprint.computeSignature(binFile);
      const fp3mf = shapeprint.computeSignature(cube3mf);
      ok(fpStl && !fpStl.skipped, 'STL 应算出指纹');
      ok(fp3mf && !fp3mf.skipped, '3MF 应算出指纹');
      const sim = shapeprint.similarity(fpStl, fp3mf);
      ok(sim && sim.dist <= shapeprint.SAME_DIST, '同款立方体距离应 <= SAME_DIST，实际 ' + JSON.stringify(sim));
    });

    await test('nlquery 识别 STL 与 3MF 格式词', () => {
      const q1 = parseNL('所有 stl 模型');
      eq(q1.query.format, 'stl');
      const q2 = parseNL('大于 5mb 的 3mf');
      eq(q2.query.format, '3mf');
      ok(q2.query.sizeMin > 0);
    });

    console.log('\n[3] 端到端扫描、缩略图缓存、格式筛选与文件重命名');
    await test('Scanner 扫入 STL + 3MF，Library 按格式筛选，renameFile 保留 .stl', async () => {
      const dataDir = path.join(tmp, 'data');
      const modelsDir = path.join(tmp, 'models');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(modelsDir, { recursive: true });
      fs.copyFileSync(binFile, path.join(modelsDir, 'part-a.stl'));
      fs.copyFileSync(cube3mf, path.join(modelsDir, 'part-b.3mf'));

      process.env.PRINTSHELF_DATA_DIR = dataDir;
      const store = new Store({ dataDir });
      await store.init();
      const thumbs = new ThumbnailService({ store });
      const scanner = new Scanner({ store, thumbs });
      const library = new LibraryService({ store });

      const rep = await scanner.scanPath(modelsDir);
      scanner.dispose();
      eq(rep.added, 2, '应扫入 1 个 STL + 1 个 3MF');

      const defaultAll = library.query({ smart: 'all' });
      eq(defaultAll.items.length, 1, '全部模型默认不显示 STL');
      eq(defaultAll.items[0].ext, '3mf');
      eq(library.stats().stlCount, 1, 'stats.stlCount 单独统计 STL');
      eq(library.stats().total, 1, 'stats.total 不混入 STL');

      const onlyStl = library.query({ format: 'stl' });
      eq(onlyStl.items.length, 1, '按 stl 筛选应只剩 1 条');
      eq(onlyStl.items[0].ext, 'stl');
      eq(onlyStl.items[0].format, 'stl');
      ok(onlyStl.items[0].thumbnail && onlyStl.items[0].thumbnail.endsWith('.png'), 'STL 应落盘 PNG 缩略图');

      const only3mf = library.query({ format: '3mf' });
      eq(only3mf.items.length, 1, '按 3mf 筛选应只剩 1 条');

      const renamed = await library.renameFile(onlyStl.items[0].id, 'renamed-part');
      eq(renamed.fileName, 'renamed-part.stl', '重命名必须保留 .stl 扩展名');
      eq(renamed.ext, 'stl');
      ok(fs.existsSync(path.join(modelsDir, 'renamed-part.stl')));
    });

    console.log('\n[4] 独立渲染器健壮性');
    await test('空数组 / 零面不抛错', () => {
      eq(renderStlThumbnail(null, 0, null), null);
      eq(renderStlThumbnail(new Float32Array(0), 0, [0, 0, 0, 0, 0, 0]), null);
    });
  } finally {
    if (prevDataDir === undefined) delete process.env.PRINTSHELF_DATA_DIR;
    else process.env.PRINTSHELF_DATA_DIR = prevDataDir;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n' + '='.repeat(60));
  console.log('STL 原生识别：' + passed + ' 通过 / ' + failures.length + ' 失败');
  if (failures.length) {
    for (const f of failures) console.log('  ✗ ' + f.name + ' :: ' + f.error.message);
    process.exitCode = 1;
  }
})();
