'use strict';
/**
 * ffmpeg 按需下载与拓竹 RTSPS 322 抽帧单元测试（不联网、不启真机）。
 *   node tests/ffmpeg-rtsp-tests.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const ffmpeg = require('../src/core/ffmpeg');
const cameraRtsp = require('../src/core/camera-rtsp');
const go2rtc = require('../src/core/go2rtc');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + (e && e.message)); }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + (e && e.message)); }
}

(async () => {
  console.log('[ffmpeg / RTSPS 322]');

  ok('isRtspBambuModel 精准识别 H2D / X1 / X2D / P2S，不误伤 A1 / P1S', () => {
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: 'H2D', name: '拓竹' }), true);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: '', name: '公司 H2D' }), true);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: 'X1C', name: 'Printer' }), true);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: 'X2D', name: 'Printer' }), true);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: 'P2S', name: 'Printer' }), true);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: 'A1', name: '拓竹 A1' }), false);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'bambu', model: 'P1S', name: '拓竹 P1S' }), false);
    assert.strictEqual(ffmpeg.isRtspBambuModel({ kind: 'snapmaker', model: 'H2D', name: 'H2D' }), false);
  });

  ok('buildRtspUrl 正确构造并转义访问码', () => {
    assert.strictEqual(
      cameraRtsp.buildRtspUrl('192.168.1.20', 'ab#cd123', 322),
      'rtsps://bblp:ab%23cd123@192.168.1.20:322/streaming/live/1'
    );
  });

  ok('friendlyStderr 将常见 RTSPS 错误翻译为可读中文', () => {
    assert.ok(/访问码/.test(cameraRtsp.friendlyStderr('Server returned 401 Unauthorized')));
    assert.ok(/322 端口/.test(cameraRtsp.friendlyStderr('Connection refused')));
    assert.ok(/超时/.test(cameraRtsp.friendlyStderr('Connection timed out')));
    assert.ok(/IP/.test(cameraRtsp.friendlyStderr('No route to host')));
    assert.strictEqual(cameraRtsp.friendlyStderr('random noise'), '');
  });

  ok('extractFfmpegFromZip 只提取 bin/ffmpeg(.exe)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-ffmpeg-'));
    try {
      const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
      const zip = new AdmZip();
      const fakeBin = Buffer.alloc(2048, 0x41);
      zip.addFile('ffmpeg-7.0-essentials_build/bin/' + exeName, fakeBin);
      zip.addFile('ffmpeg-7.0-essentials_build/README.txt', Buffer.from('readme'));
      const zipPath = path.join(tmp, 'test.zip');
      zip.writeZip(zipPath);
      const outPath = path.join(tmp, 'bin', exeName);
      ffmpeg.extractFfmpegFromZip(zipPath, outPath);
      assert.ok(fs.existsSync(outPath));
      assert.strictEqual(fs.statSync(outPath).size, 2048);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await okAsync('rtspLiveFrame 缺 ffmpeg 时返回 needFfmpeg:true', async () => {
    const r = await cameraRtsp.rtspLiveFrame({ host: '192.168.1.20', accessCode: '12345678', ffmpegPath: '' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.needFfmpeg, true);
  });

  ok('go2rtc.buildConfigYaml 严格绑定 127.0.0.1 且禁用 rtsp 暴露', () => {
    const y = go2rtc.buildConfigYaml(19840, 18555);
    assert.ok(y.includes('listen: "127.0.0.1:19840"'));
    assert.ok(y.includes('listen: "127.0.0.1:18555"'));
    assert.ok(y.includes('rtsp:\n  listen: ""'));
  });

  ok('go2rtc.safeStreamName 清洗非法字符', () => {
    assert.strictEqual(go2rtc.safeStreamName('pr123/a b?c'), 'pr123_a_b_c');
  });

  ok('go2rtc.extractGo2rtcFromZip 正确提取 go2rtc(.exe)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-go2rtc-'));
    try {
      const exeName = process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
      const zip = new AdmZip();
      const fakeBin = Buffer.alloc(4096, 0x42);
      zip.addFile(exeName, fakeBin);
      const zipPath = path.join(tmp, 'go2rtc.zip');
      zip.writeZip(zipPath);
      const outPath = path.join(tmp, 'bin', exeName);
      go2rtc.extractGo2rtcFromZip(zipPath, outPath);
      assert.ok(fs.existsSync(outPath));
      assert.strictEqual(fs.statSync(outPath).size, 4096);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await okAsync('go2rtc.probeTcpPort 对未监听端口返回 ok:false', async () => {
    const r = await go2rtc.probeTcpPort('127.0.0.1', 65432, 800);
    assert.strictEqual(r.ok, false);
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
