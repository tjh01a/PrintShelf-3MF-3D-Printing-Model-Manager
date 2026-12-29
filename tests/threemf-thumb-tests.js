'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { parse3mf } = require('../src/core/model3mf');
const paths = require('../src/core/paths');
const Store = require('../src/core/store');
const ThumbnailService = require('../src/core/thumbs');
const Scanner = require('../src/core/scanner');
const utils = require('../src/core/utils');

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

function makeCube3mf(outPath, { withColors = true, withThumb = false, singleTri = false } = {}) {
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    '<Default Extension="png" ContentType="image/png"/></Types>', 'utf8'));
  const relThumb = withThumb
    ? '<Relationship Target="/Metadata/plate_1.png" Id="rel1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/>'
    : '';
  zip.addFile('_rels/.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>' +
    relThumb + '</Relationships>', 'utf8'));

  const mats = withColors
    ? '<basematerials id="1"><base name="red" displaycolor="#E53935FF"/><base name="blue" displaycolor="#1E88E5FF"/></basematerials>'
    : '';
  const tris = singleTri
    ? '<triangle v1="0" v2="1" v3="2"/>'
    : [
      [0, 2, 1, 0], [0, 3, 2, 0],
      [4, 5, 6, 1], [4, 6, 7, 1],
      [0, 1, 5, 0], [0, 5, 4, 0],
      [2, 3, 7, 1], [2, 7, 6, 1],
      [1, 2, 6, 0], [1, 6, 5, 0],
      [3, 0, 4, 1], [3, 4, 7, 1],
    ].map(([a, b, c, p]) => withColors
      ? `<triangle v1="${a}" v2="${b}" v3="${c}" pid="1" p1="${p}"/>`
      : `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('\n');

  const modelXml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n' +
    '<resources>\n' + mats + '\n' +
    '<object id="2" name="cube" type="model"' + (withColors ? ' pid="1" pindex="0"' : '') + '>\n' +
    '<mesh><vertices>\n' +
    '<vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="20" y="20" z="0"/><vertex x="0" y="20" z="0"/>\n' +
    '<vertex x="0" y="0" z="20"/><vertex x="20" y="0" z="20"/><vertex x="20" y="20" z="20"/><vertex x="0" y="20" z="20"/>\n' +
    '</vertices><triangles>\n' + tris + '\n</triangles></mesh></object>\n' +
    '</resources><build><item objectid="2"/></build></model>';

  zip.addFile('3D/3dmodel.model', Buffer.from(modelXml, 'utf8'));
  if (withThumb) {
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64');
    zip.addFile('Metadata/plate_1.png', png1x1);
  }
  zip.writeZip(outPath);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-3mf-thumb-'));
  try {
    await test('无内嵌图彩色 3MF：自动渲染 3D PNG 缩略图', async () => {
      const f = path.join(tmp, 'colored_nothumb.3mf');
      makeCube3mf(f, { withColors: true, withThumb: false });
      const r = await parse3mf(f);
      assert.strictEqual(r.ok, true);
      assert.ok(r.thumbnail && r.thumbnail.data && r.thumbnail.data.length > 500, '应产出非空 PNG');
      assert.strictEqual(r.thumbnail.entry, '__rendered_3d__');
      assert.strictEqual(r.thumbnail.data[0], 0x89); // PNG magic
      assert.strictEqual(r.thumbnail.data[1], 0x50);
      assert.strictEqual(r.meta.hasThumbnail, true);
      assert.strictEqual(r.meta.thumbRenderTried, true);
    });

    await test('有内嵌图 3MF：优先使用原内嵌图，不触发 3D 兜底', async () => {
      const f = path.join(tmp, 'with_thumb.3mf');
      makeCube3mf(f, { withColors: true, withThumb: true });
      const r = await parse3mf(f);
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.thumbnail.entry, 'Metadata/plate_1.png');
      assert.strictEqual(r.meta.thumbRenderTried, undefined);
    });

    await test('退化单面极简 3MF：保持 null 走 SVG 占位图（不破坏兼容契约）', async () => {
      const f = path.join(tmp, 'single_tri.3mf');
      makeCube3mf(f, { withColors: false, withThumb: false, singleTri: true });
      const r = await parse3mf(f);
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.thumbnail, null);
      assert.strictEqual(r.meta.hasThumbnail, false);
      assert.strictEqual(r.meta.thumbRenderTried, true);
    });

    await test('增量扫描补齐：旧库 .svg 占位无图 3MF 刷新一次自动升级为 .png', async () => {
      const dataDir = path.join(tmp, 'data');
      const modelsDir = path.join(tmp, 'models');
      fs.mkdirSync(modelsDir, { recursive: true });
      const f = path.join(modelsDir, 'pincraft_cut.3mf');
      makeCube3mf(f, { withColors: true, withThumb: false });

      paths.setDataDir(dataDir);
      const store = new Store({ dataDir });
      await store.init();
      const thumbs = new ThumbnailService({ store });

      // 模拟旧版库里已扫过且生成了 .svg 占位图、未标记 thumbRenderTried
      const st = fs.statSync(f);
      const oldSvg = await thumbs.ensureFor(
        { path: f, title: 'pincraft_cut', fileName: 'pincraft_cut.3mf', format: '3mf' },
        { force: true, parseResult: { ok: true, thumbnail: null } }
      );
      assert.ok(oldSvg && oldSvg.endsWith('.svg'), '旧缓存应为 .svg');

      await store.updateSettings({
        folders: [{ id: 'f1', path: modelsDir, enabled: true, recursive: true, addedAt: 0, lastScanAt: null }],
      });
      const realId = utils.sha1(utils.pathKey(f)).slice(0, 20);
      await store.updateLibrary((lib) => {
        lib.models[realId] = {
          id: realId,
          path: f,
          fileName: 'pincraft_cut.3mf',
          ext: '3mf',
          format: '3mf',
          folderId: 'f1',
          size: st.size,
          mtime: Math.round(st.mtimeMs),
          status: 'ok',
          parseError: null,
          thumbnail: oldSvg,
          thumbSource: null,
          meta: { hasThumbnail: false },
        };
      });

      const scanner = new Scanner({ store, thumbs });
      try {
        const rep = await scanner.scanAll({ force: false });
        assert.strictEqual(rep.unchanged, 0, '旧无图 .svg 3MF 不应跳过');
        const lib = store.getLibrary();
        const rec = lib.models[realId];
        assert.ok(rec && rec.thumbnail && rec.thumbnail.endsWith('.png'),
          '应已升级为 .png 缩略图，实际：' + JSON.stringify({ rep, rec }));
        assert.strictEqual(rec.thumbSource, '__rendered_3d__');
        assert.strictEqual(rec.meta.thumbRenderTried, true);

        // 第二次普通扫描：不再重复渲染，走 unchanged
        const rep2 = await scanner.scanAll({ force: false });
        assert.strictEqual(rep2.unchanged, 1, '已补齐后二次扫描应直接跳过');
      } finally {
        scanner.dispose();
      }
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  console.log(`\n3MF 3D 缩略图测试：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
})();
