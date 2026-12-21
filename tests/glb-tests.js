'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const modelglb = require('../src/core/modelglb');
const utils = require('../src/core/utils');
const Library = require('../src/core/library');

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

(async () => {
  await ok('utils 识别 .glb 文件与格式', () => {
    assert.strictEqual(utils.isModelGlb('foo.glb'), true);
    assert.strictEqual(utils.isModelGlb('foo.GLB'), true);
    assert.strictEqual(utils.isModelGlb('foo.stl'), false);
    assert.strictEqual(utils.isModelFile('foo.glb'), true);
    assert.strictEqual(utils.isModelFile('foo.glb', { includeGlb: false }), false);
    assert.strictEqual(utils.modelFormatOf('foo.glb'), 'glb');
  });

  // 最小合法 GLB（1 个三角形，Y-up）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'printshelf-glb-'));
  try {
    const verts = Buffer.alloc(36);
    verts.writeFloatLE(0, 0); verts.writeFloatLE(0, 4); verts.writeFloatLE(0, 8);
    verts.writeFloatLE(10, 12); verts.writeFloatLE(0, 16); verts.writeFloatLE(0, 20);
    verts.writeFloatLE(0, 24); verts.writeFloatLE(15, 28); verts.writeFloatLE(0, 32);
    const idxs = Buffer.alloc(6);
    idxs.writeUInt16LE(0, 0); idxs.writeUInt16LE(1, 2); idxs.writeUInt16LE(2, 4);
    const binPad = Buffer.alloc(2);
    const binBody = Buffer.concat([verts, idxs, binPad]);
    const gltf = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: binBody.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 6 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [10, 15, 0] },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      meshes: [{ name: 'tri', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: [{ mesh: 0 }],
    };
    let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
    while (jsonBuf.length % 4 !== 0) jsonBuf = Buffer.concat([jsonBuf, Buffer.from(' ')]);
    const totalLen = 12 + 8 + jsonBuf.length + 8 + binBody.length;
    const hdr = Buffer.alloc(12);
    hdr.writeUInt32LE(modelglb.GLB_MAGIC, 0); hdr.writeUInt32LE(2, 4); hdr.writeUInt32LE(totalLen, 8);
    const jh = Buffer.alloc(8); jh.writeUInt32LE(jsonBuf.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
    const bh = Buffer.alloc(8); bh.writeUInt32LE(binBody.length, 0); bh.writeUInt32LE(0x004e4942, 4);
    const miniPath = path.join(tmp, 'mini.glb');
    fs.writeFileSync(miniPath, Buffer.concat([hdr, jh, jsonBuf, bh, binBody]));

    await ok('解析最小 GLB 并生成 PNG 缩略图', async () => {
      const r = await modelglb.parseGlb(miniPath, { withThumbnail: true, withMeta: true });
      assert.strictEqual(r.ok, true, r.error);
      assert.strictEqual(r.meta.format, 'glb');
      assert.strictEqual(r.meta.triangleCount, 1);
      assert.strictEqual(r.meta.vertexCount, 3);
      assert.deepStrictEqual(r.meta.bboxMm, [10, 0, 15]);
      assert.ok(r.thumbnail && Buffer.isBuffer(r.thumbnail.data) && r.thumbnail.data.length > 100);
      assert.strictEqual(r.thumbnail.entry, 'glb-render.png');
      assert.strictEqual(r.thumbnail.mime, 'image/png');
      assert.strictEqual(r.thumbnail.data.subarray(1, 4).toString('ascii'), 'PNG');
    });

    await ok('Library stats() 与 query() 独立统计/筛选 GLB', () => {
      const models = {
        m1: { id: 'm1', path: 'a.3mf', fileName: 'a.3mf', format: '3mf', size: 100, status: 'ok', printStatus: 'unprinted', createdAt: 1 },
        g1: { id: 'g1', path: 'b.glb', fileName: 'b.glb', format: 'glb', size: 200, status: 'ok', printStatus: 'unprinted', createdAt: 2 },
      };
      const lib = new Library({ store: { getLibrary: () => ({ models, categories: [], tags: [], views: [] }), getSettings: () => ({}) } });
      const st = lib.stats();
      assert.strictEqual(st.total, 1);
      assert.strictEqual(st.glbCount, 1);
      assert.strictEqual(st.glbSize, 200);
      const qAll = lib.query({ smart: 'all' });
      assert.strictEqual(qAll.items.length, 1);
      assert.strictEqual(qAll.items[0].id, 'm1');
      const qGlb = lib.query({ smart: 'all', format: 'glb' });
      assert.strictEqual(qGlb.items.length, 1);
      assert.strictEqual(qGlb.items[0].id, 'g1');
    });

    const realGlb = 'c:\\Users\\10104\\Desktop\\20261217233200_d7fc880f.glb';
    if (fs.existsSync(realGlb)) {
      await ok('实测桌面真实高模 GLB（58.7 MB / ~200万面）生成缩略图', async () => {
        const t0 = Date.now();
        const r = await modelglb.parseGlb(realGlb, { withThumbnail: true, withMeta: true });
        const ms = Date.now() - t0;
        assert.strictEqual(r.ok, true, r.error);
        assert.ok(r.meta.triangleCount > 1000000);
        assert.ok(r.thumbnail && Buffer.isBuffer(r.thumbnail.data) && r.thumbnail.data.length > 500);
        assert.strictEqual(r.thumbnail.data.subarray(1, 4).toString('ascii'), 'PNG');
        console.log(`      实测耗时 ${ms}ms · ${r.meta.triangleCount} 面 · PNG ${r.thumbnail.data.length} B`);
      });
    }

    console.log(`\nGLB tests: ${passed} passed`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
})();
