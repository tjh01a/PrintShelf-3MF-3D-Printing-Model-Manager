'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { readPlateThumbnails } = require('../src/core/model3mf');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-plates-'));
  try {
    const file = path.join(dir, 'multi.3mf');
    const zip = new AdmZip();
    const fakePng = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]);
    // 同时放 plate_1.png, plate_1_small.png, plate_no_light_1.png → 应只选 plate_1_small.png
    zip.addFile('Metadata/plate_1.png', fakePng('p1-full'));
    zip.addFile('Metadata/plate_1_small.png', fakePng('p1-small'));
    zip.addFile('Metadata/plate_no_light_1.png', fakePng('p1-nolight'));
    // 只有原图
    zip.addFile('Metadata/plate_2.png', fakePng('p2-full'));
    // 只有 no_light
    zip.addFile('Metadata/plate_no_light_3.png', fakePng('p3-nolight'));
    // top_ / pick_ 不应被算作分盘
    zip.addFile('Metadata/top_1.png', fakePng('top'));
    zip.addFile('Metadata/pick_1.png', fakePng('pick'));
    zip.writeZip(file);

    const res = await readPlateThumbnails(file, { maxPlates: 2 });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.total, 3, '应识别 3 盘（去重并忽略 top_/pick_）');
    assert.strictEqual(res.plates.length, 2, '应受 maxPlates=2 限制');
    assert.strictEqual(res.plates[0].index, 1);
    assert.strictEqual(res.plates[0].entry, 'Metadata/plate_1_small.png', '优先取 _small 缩略图');
    assert.ok(res.plates[0].dataUrl.startsWith('data:image/png;base64,'));
    assert.strictEqual(res.plates[1].index, 2);
    assert.strictEqual(res.plates[1].entry, 'Metadata/plate_2.png');

    // 不限数量 → 3 盘按盘号升序
    const resAll = await readPlateThumbnails(file, { maxPlates: 12 });
    assert.strictEqual(resAll.plates.length, 3);
    assert.strictEqual(resAll.plates[2].entry, 'Metadata/plate_no_light_3.png');

    // 不存在的文件不抛异常
    const miss = await readPlateThumbnails(path.join(dir, 'nope.3mf'));
    assert.strictEqual(miss.ok, false);
    assert.strictEqual(miss.plates.length, 0);

    console.log('plate-thumbs-tests: ALL PASSED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
