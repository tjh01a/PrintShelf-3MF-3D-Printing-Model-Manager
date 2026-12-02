'use strict';
/**
 * 更新器测试（纯 Node，不联网、不运行安装包）。
 *   node tests/updater-tests.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const {
  Updater, compareVersion, buildHelperScript, buildLauncherScript, assertSafeAsset,
} = require('../src/core/updater');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function jsonResponse(obj) {
  return {
    ok: true, status: 200,
    headers: { get: () => null },
    json: async () => obj,
  };
}
function binResponse(buf, status = 200) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (name) => String(name).toLowerCase() === 'content-length' ? String(buf.length) : null },
    body: Readable.toWeb(Readable.from([buf])),
  };
}

const PAYLOAD = Buffer.from('fake-setup-exe-content-'.repeat(200), 'utf8');
const DIGEST = sha256(PAYLOAD);
const ASSET_URL = 'https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/download/v1.2.4/3MF-Model-Manager-1.2.4-setup.exe';
const API_ASSET_URL = 'https://api.github.com/repos/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/assets/123456';

function makeRelease(overrides = {}) {
  return Object.assign({
    tag_name: 'v1.2.4',
    name: 'PrintShelf 1.2.4',
    html_url: 'https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/tag/v1.2.4',
    published_at: '2026-11-30T10:00:00Z',
    body: '修复若干问题',
    assets: [{
      name: '3MF-Model-Manager-1.2.4-setup.exe',
      size: PAYLOAD.length,
      browser_download_url: ASSET_URL,
      url: API_ASSET_URL,
      digest: 'sha256:' + DIGEST,
    }],
  }, overrides);
}

function makeFetch(release, payload = PAYLOAD, status = 200) {
  return async (url) => {
    const u = String(url);
    if (u.endsWith('/releases/latest')) return jsonResponse(release);
    if (u === ASSET_URL) return binResponse(payload, status);
    if (u.includes('evil.example')) return binResponse(payload, status);
    throw new Error('unexpected fetch: ' + u);
  };
}

async function main() {
  console.log('\n[1] 版本比较');
  ok('1.2.3 < 1.2.4', compareVersion('1.2.3', '1.2.4') < 0);
  ok('v1.2.4 = 1.2.4', compareVersion('v1.2.4', '1.2.4') === 0);
  ok('1.10.0 > 1.9.9', compareVersion('1.10.0', '1.9.9') > 0);
  ok('正式版 > 预发布', compareVersion('1.2.4', '1.2.4-beta') > 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'printshelf-updater-test-'));
  try {
    console.log('\n[2] 检查更新');
    const up = new Updater({
      currentVersion: '1.2.3', cacheDir: tmp, installDir: tmp,
      isInstalled: () => true,
      fetchImpl: makeFetch(makeRelease()),
    });
    const info = await up.check();
    ok('发现新版本', info.hasUpdate === true && info.latestVersion === '1.2.4');
    ok('选中 setup 资产', info.asset && info.asset.name === '3MF-Model-Manager-1.2.4-setup.exe');
    ok('解析 digest', info.asset && info.asset.digest === DIGEST);
    ok('安装版可更新', info.installable === true);

    const same = new Updater({
      currentVersion: '1.2.4', cacheDir: tmp, installDir: tmp,
      isInstalled: () => true,
      fetchImpl: makeFetch(makeRelease()),
    });
    const sameInfo = await same.check();
    ok('同版本不提示更新', sameInfo.hasUpdate === false);

    const missing = new Updater({
      currentVersion: '1.2.3', cacheDir: tmp, installDir: tmp,
      isInstalled: () => true,
      fetchImpl: makeFetch(makeRelease({ assets: [] })),
    });
    const missingInfo = await missing.check();
    ok('没有安装包时说明原因', missingInfo.hasUpdate === true && !missingInfo.asset && !!missingInfo.reason);

    console.log('\n[3] 下载与 SHA-256 校验');
    const events = [];
    up.on('progress', (p) => events.push(p));
    const dl = await up.download();
    ok('下载到缓存目录', fs.existsSync(dl.path) && path.dirname(dl.path) === tmp);
    ok('文件内容一致', fs.readFileSync(dl.path).equals(PAYLOAD));
    ok('SHA-256 正确', dl.sha256 === DIGEST);
    ok('有下载进度', events.length > 0 && events[events.length - 1].percent === 100);

    const again = await up.download();
    ok('重复下载复用缓存', again.cached === true && fs.existsSync(again.path));

    const fallbackDir = path.join(tmp, 'fallback');
    const fallback = new Updater({
      currentVersion: '1.2.3', cacheDir: fallbackDir, installDir: fallbackDir,
      isInstalled: () => true,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/releases/latest')) return jsonResponse(makeRelease());
        if (u === ASSET_URL) throw new Error('github.com unreachable');
        if (u === API_ASSET_URL) return binResponse(PAYLOAD);
        throw new Error('unexpected fetch: ' + u);
      },
    });
    await fallback.check();
    const fb = await fallback.download();
    ok('github.com 不通时走 API 资产地址', fs.readFileSync(fb.path).equals(PAYLOAD));

    const badDir = path.join(tmp, 'bad');
    const bad = new Updater({
      currentVersion: '1.2.3', cacheDir: badDir, installDir: badDir,
      isInstalled: () => true,
      fetchImpl: makeFetch(makeRelease({
        assets: [{
          name: '3MF-Model-Manager-1.2.4-setup.exe', size: PAYLOAD.length,
          browser_download_url: ASSET_URL, digest: 'sha256:' + ('0'.repeat(64)),
        }],
      })),
    });
    await bad.check();
    let badErr = null;
    try { await bad.download(); } catch (e) { badErr = e; }
    ok('校验失败会报错', !!badErr && /校验失败/.test(badErr.message));
    ok('校验失败不留文件', !fs.existsSync(path.join(badDir, '3MF-Model-Manager-1.2.4-setup.exe')));

    console.log('\n[4] 下载地址白名单');
    let unsafeErr = null;
    try {
      assertSafeAsset({ name: '3MF-Model-Manager-1.2.4-setup.exe', url: 'https://evil.example/3MF-Model-Manager-1.2.4-setup.exe' });
    } catch (e) { unsafeErr = e; }
    ok('拒绝非 GitHub 地址', !!unsafeErr && /不属于当前仓库/.test(unsafeErr.message));
    let apiSafe = null;
    try {
      apiSafe = assertSafeAsset(
        { name: '3MF-Model-Manager-1.2.4-setup.exe' },
        'https://api.github.com/repos/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/assets/123456'
      );
    } catch (e) { apiSafe = e; }
    ok('允许本仓库的 API 资产地址', apiSafe && apiSafe.hostname === 'api.github.com');

    console.log('\n[5] 安装前置条件');
    const portable = new Updater({
      currentVersion: '1.2.3', cacheDir: tmp, installDir: tmp,
      isInstalled: () => false,
      fetchImpl: makeFetch(makeRelease()),
    });
    await portable.check();
    let pe = null;
    try { await portable.install(); } catch (e) { pe = e; }
    ok('绿色版拒绝覆盖安装', !!pe && pe.code === 'NOT_INSTALLED');

    const script = buildHelperScript({
      pid: 1234,
      installer: 'C:\\Temp\\3MF-Model-Manager-1.2.4-setup.exe',
      appExe: 'C:\\Program Files\\PrintShelf\\3MF模型管理器.exe',
      installDir: 'C:\\Program Files\\PrintShelf',
      logFile: 'C:\\Temp\\update.log',
      readyFile: 'C:\\Temp\\helper.ready',
      expectedVersion: '1.2.5',
    });
    ok('助手等待主进程退出', /Wait-Process -Id \$pidToWait/.test(script));
    ok('助手写入启动回执', /Set-Content -LiteralPath \$readyFile/.test(script));
    ok('助手静默运行安装包', /ArgumentList \$argLine/.test(script) && /\/S/.test(script));
    ok('助手指定当前安装目录', /\/D=/ .test(script) && /\$argLine = \$argLine \+ ' \/D='/.test(script));
    ok('助手安装后校验版本', /installed version=/.test(script) && /expectedVersion/.test(script));
    ok('助手安装后重启应用', /Start-Process -FilePath \$appExe/.test(script));
    ok('失败时保留安装包', /kept installer/.test(script));
    ok('助手不删除数据目录', !/RMDir|Remove-Item.*data/i.test(script));

    const launcher = buildLauncherScript({
      scriptFile: 'C:\\Temp\\run-update.ps1',
      powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    });
    ok('用 WScript 脱离主进程启动助手', /WScript\.Shell/.test(launcher));
    ok('WScript 隐藏运行 PowerShell', /sh\.Run .*0, False/.test(launcher));
    ok('启动器传递 PowerShell 脚本', /run-update\.ps1/.test(launcher));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n' + (fail ? 'FAILED' : 'ALL PASSED') + ': ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
