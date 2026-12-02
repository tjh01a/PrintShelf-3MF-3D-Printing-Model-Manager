'use strict';
/**
 * 软件内更新：查 GitHub Release、下载安装包、退出后静默覆盖安装。
 *
 * 设计边界：
 * - 只允许从固定仓库的 Release 下载 `3MF-Model-Manager-<版本>-setup.exe`；
 * - 下载后必须匹配 GitHub 返回的 SHA-256（没有 digest 时至少校验大小）；
 * - 只支持安装版自我更新；绿色版/开发版只提供 Release 链接，不覆盖目录；
 * - 安装前退出当前进程，由独立 PowerShell 助手等待进程结束后再运行 NSIS 静默安装；
 * - 安装包只覆盖程序文件，不碰 data/、不碰用户原来的 3MF。
 */
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const REPO = 'tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager';
const API_BASE = 'https://api.github.com';
const APP_NAME = '3MF模型管理器';
const CACHE_DIR = path.join(os.tmpdir(), 'PrintShelf-update');
const ASSET_RE = /^3MF-Model-Manager-(\d+\.\d+\.\d+)-setup\.exe$/i;
const REQUEST_TIMEOUT = 20000;
const REQUEST_RETRIES = 2;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function cleanVersion(v) {
  return String(v == null ? '' : v).trim().replace(/^v/i, '');
}

function parseVersion(v) {
  const m = cleanVersion(v).match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
}

function compareVersion(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    if (x.parts[i] !== y.parts[i]) return x.parts[i] > y.parts[i] ? 1 : -1;
  }
  // 1.0.0 正式版高于 1.0.0-beta；两边都有预发布标识时按字符串稳定排序。
  if (!x.pre && y.pre) return 1;
  if (x.pre && !y.pre) return -1;
  if (!x.pre && !y.pre) return 0;
  return x.pre === y.pre ? 0 : (x.pre > y.pre ? 1 : -1);
}

function psQuote(v) {
  return String(v == null ? '' : v).replace(/'/g, "''");
}

function vbsQuote(v) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}

function formatBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
}

function defaultInstallDir() {
  return path.dirname(process.execPath);
}

function hasUninstaller(dir) {
  try { return fs.existsSync(path.join(dir, 'uninstall.exe')); } catch (_) { return false; }
}

function assertSafeAsset(asset, rawUrl) {
  if (!asset || !asset.name) throw new Error('更新包信息不完整');
  if (!ASSET_RE.test(asset.name)) throw new Error('更新包文件名不符合约定，已拒绝下载');
  const target = rawUrl || asset.url || asset.browser_download_url || '';
  let u;
  try { u = new URL(target); } catch (_) { throw new Error('更新包地址无效'); }
  if (u.protocol !== 'https:') throw new Error('更新包不是 HTTPS 地址，已拒绝下载');
  // 标准下载地址：github.com/<repo>/releases/download/...
  if (u.hostname === 'github.com' && u.pathname.startsWith('/' + REPO + '/releases/download/')) return u;
  // 备用下载地址：api.github.com/repos/<repo>/releases/assets/<id>
  // 中国网络下 github.com 可能连不上，API 域名通常可用；仍然只允许本仓库。
  if (u.hostname === 'api.github.com' && u.pathname.startsWith('/repos/' + REPO + '/releases/assets/')) return u;
  throw new Error('更新包不属于当前仓库，已拒绝下载');
}

function buildHelperScript({ pid, installer, appExe, logFile, installDir, readyFile, expectedVersion }) {
  return `$ErrorActionPreference = 'Continue'
$pidToWait = ${Math.max(0, Math.floor(Number(pid) || 0))}
$installer = '${psQuote(installer)}'
$appExe = '${psQuote(appExe)}'
$installDir = '${psQuote(installDir)}'
$logFile = '${psQuote(logFile)}'
$readyFile = '${psQuote(readyFile)}'
$expectedVersion = '${psQuote(expectedVersion)}'
function Log([string]$m) {
  try { Add-Content -LiteralPath $logFile -Encoding UTF8 -Value (('[{0}] {1}' -f (Get-Date -Format o), $m)) } catch {}
}
Log ('update helper start pid=' + $PID)
try {
  if ($readyFile) {
    Set-Content -LiteralPath $readyFile -Value ([string]$PID) -Encoding UTF8 -Force
    Log 'helper ready'
  }
} catch {
  Log ('ready file error: ' + $_.Exception.Message)
}
$exitCode = -1
try {
  if ($pidToWait -gt 0) {
    Wait-Process -Id $pidToWait -Timeout 90 -ErrorAction SilentlyContinue
    Log 'main process exited'
  }
  Start-Sleep -Milliseconds 700
  $argLine = '/S'
  if ($installDir) { $argLine = $argLine + ' /D=' + $installDir }
  Log ('run installer ' + $argLine)
  # ArgumentList 用单个字符串，避免 PowerShell 给 /D=... 自动加引号；
  # NSIS 要求 /D 是最后一个参数，且路径里的空格不能被引号包住。
  $p = Start-Process -FilePath $installer -ArgumentList $argLine -Wait -PassThru -ErrorAction Stop
  if ($p) { $exitCode = [int]$p.ExitCode }
  Log ('installer exit=' + $exitCode)
} catch {
  Log ('installer error: ' + $_.Exception.Message)
}
Start-Sleep -Milliseconds 900
$versionAfter = ''
try {
  if (Test-Path -LiteralPath $appExe) {
    $versionAfter = [string](Get-Item -LiteralPath $appExe).VersionInfo.ProductVersion
  }
} catch {}
Log ('installed version=' + $versionAfter)
$restarted = $false
for ($i = 0; $i -lt 12; $i++) {
  if (Test-Path -LiteralPath $appExe) {
    try { Start-Process -FilePath $appExe; Log 'app restarted'; $restarted = $true; break } catch { Log ('restart error: ' + $_.Exception.Message) }
  }
  Start-Sleep -Seconds 1
}
$versionOk = ($exitCode -eq 0)
if ($versionOk -and $expectedVersion -and $versionAfter) {
  $versionOk = ($versionAfter -eq $expectedVersion -or $versionAfter.StartsWith($expectedVersion + '.'))
}
if (-not $versionOk) {
  Log ('update verification failed; kept installer: ' + $installer)
} else {
  try { Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue; Log 'installer removed' } catch {}
}
Log 'update helper done'
`;
}

/**
 * Windows PowerShell 直接 detached 启动会立刻退出（DETACHED_PROCESS 下
 * PowerShell 5.1 不执行 -File），表现为软件关闭后安装器根本没跑。
 * 用 wscript.exe 作为 GUI 宿主，隐藏地拉起 PowerShell，才能跨过主进程退出。
 */
function buildLauncherScript({ scriptFile, powershell }) {
  const exe = powershell || 'powershell.exe';
  const command = `"${exe}" -NoProfile -ExecutionPolicy Bypass -File "${scriptFile}"`;
  return `Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run ${vbsQuote(command)}, 0, False
`;
}

class Updater extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.currentVersion = cleanVersion(opts.currentVersion || '0.0.0');
    this.repo = opts.repo || REPO;
    this.apiBase = String(opts.apiBase || API_BASE).replace(/\/+$/, '');
    this.cacheDir = opts.cacheDir || CACHE_DIR;
    this.appExe = opts.appExe || process.execPath;
    this.installDir = opts.installDir || defaultInstallDir();
    this.fetchImpl = opts.fetchImpl || global.fetch;
    this.isInstalled = typeof opts.isInstalled === 'function'
      ? opts.isInstalled
      : () => hasUninstaller(this.installDir);
    this._latest = null;
    this._downloaded = null;
    this._checking = null;
    this._downloading = null;
  }

  status() {
    return {
      currentVersion: this.currentVersion,
      installable: !!this.isInstalled(),
      installDir: this.installDir,
      cacheDir: this.cacheDir,
    };
  }

  async _fetch(url, options = {}) {
    if (typeof this.fetchImpl !== 'function') throw new Error('当前环境不支持网络请求');
    let lastError = null;
    for (let attempt = 0; attempt <= REQUEST_RETRIES; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
      try {
        const res = await this.fetchImpl(url, Object.assign({}, options, { signal: ctrl.signal }));
        // 5xx 是服务端临时问题，退避重试；4xx 直接交给调用方判断。
        if (res && res.status >= 500 && attempt < REQUEST_RETRIES) {
          lastError = new Error('HTTP ' + res.status);
          await sleep(600 * (attempt + 1));
          continue;
        }
        return res;
      } catch (e) {
        lastError = e;
        if (attempt < REQUEST_RETRIES) {
          await sleep(600 * (attempt + 1));
          continue;
        }
        if (e && (e.name === 'AbortError' || /aborted/i.test(e.message || ''))) {
          throw new Error('连接 GitHub 超时，请检查网络后重试');
        }
        throw new Error('连接 GitHub 失败，请检查网络后重试（' + ((e && e.message) || '网络错误') + '）');
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error('连接 GitHub 失败，请检查网络后重试（' + ((lastError && lastError.message) || '网络错误') + '）');
  }

  async check() {
    if (this._checking) return this._checking;
    this._checking = this._check().finally(() => { this._checking = null; });
    return this._checking;
  }

  async _check() {
    const url = this.apiBase + '/repos/' + this.repo + '/releases/latest';
    const res = await this._fetch(url, {
      headers: {
        'User-Agent': 'PrintShelf/' + this.currentVersion,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      if (status === 404) throw new Error('GitHub 上还没有发布版本');
      if (status === 403) throw new Error('GitHub API 访问受限，请稍后再试');
      throw new Error('检查更新失败（HTTP ' + status + '）');
    }
    let release;
    try { release = await res.json(); } catch (_) { throw new Error('GitHub 返回的版本信息无法解析'); }
    if (!release || !release.tag_name) throw new Error('GitHub 返回的版本信息不完整');

    const latestVersion = cleanVersion(release.tag_name);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((a) => {
      const m = ASSET_RE.exec(String(a && a.name || ''));
      return m && compareVersion(m[1], latestVersion) === 0;
    }) || null;

    let digest = '';
    if (asset && typeof asset.digest === 'string') {
      const m = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest.trim());
      if (m) digest = m[1].toLowerCase();
    }

    this._latest = {
      currentVersion: this.currentVersion,
      latestVersion,
      hasUpdate: compareVersion(latestVersion, this.currentVersion) > 0,
      installable: !!this.isInstalled(),
      releaseUrl: release.html_url || ('https://github.com/' + this.repo + '/releases'),
      releaseName: release.name || ('PrintShelf ' + latestVersion),
      publishedAt: release.published_at || '',
      notes: String(release.body || '').slice(0, 12000),
      asset: asset ? {
        name: asset.name,
        size: Number(asset.size) || 0,
        sizeText: formatBytes(asset.size),
        url: asset.browser_download_url || '',
        apiUrl: asset.url || '',
        id: asset.id || 0,
        digest,
      } : null,
      checkedAt: Date.now(),
    };
    if (this._latest.hasUpdate && !asset) {
      this._latest.reason = '新版本已经发布，但还没有找到对应的安装包';
    }
    return this._latest;
  }

  async download() {
    if (this._downloading) return this._downloading;
    this._downloading = this._download().finally(() => { this._downloading = null; });
    return this._downloading;
  }

  async _download() {
    if (!this._latest) await this.check();
    const latest = this._latest;
    if (!latest || !latest.hasUpdate) throw new Error('当前已经是最新版本');
    if (!latest.asset) throw new Error(latest.reason || '没有找到可下载的安装包');
    const candidates = [latest.asset.url, latest.asset.apiUrl].filter(Boolean);
    if (!candidates.length) throw new Error('更新包地址为空');
    for (const candidate of candidates) assertSafeAsset(latest.asset, candidate);
    await fsp.mkdir(this.cacheDir, { recursive: true });
    const target = path.join(this.cacheDir, latest.asset.name);
    const part = target + '.part';

    const validExisting = async () => {
      try {
        const st = await fsp.stat(target);
        if (latest.asset.size && st.size !== latest.asset.size) return false;
        if (!latest.asset.digest) return true;
        const hash = await sha256File(target);
        return hash === latest.asset.digest;
      } catch (_) { return false; }
    };
    if (await validExisting()) {
      this._downloaded = { path: target, name: latest.asset.name, size: (await fsp.stat(target)).size, cached: true };
      this.emit('progress', { received: this._downloaded.size, total: this._downloaded.size, percent: 100, phase: 'done', cached: true });
      return this._downloaded;
    }

    // 只清理本工具下载过的旧安装包，不碰用户自己的文件。
    try {
      for (const name of await fsp.readdir(this.cacheDir)) {
        if (name !== latest.asset.name && /^3MF-Model-Manager-.*-setup\.exe(?:\.part)?$/i.test(name)) {
          await fsp.rm(path.join(this.cacheDir, name), { force: true }).catch(() => {});
        }
      }
    } catch (_) { /* 清不掉不影响下载 */ }

    let res = null;
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const r = await this._fetch(candidate, {
          headers: { 'User-Agent': 'PrintShelf/' + this.currentVersion, Accept: 'application/octet-stream' },
          redirect: 'follow',
        });
        if (r && r.ok) { res = r; break; }
        lastError = new Error('HTTP ' + (r ? r.status : 0));
      } catch (e) {
        lastError = e;
      }
    }
    if (!res) throw new Error('下载更新包失败：' + ((lastError && lastError.message) || '网络错误'));
    if (!res.body) throw new Error('下载更新包失败：服务器没有返回文件内容');

    const total = Number(res.headers.get('content-length')) || latest.asset.size || 0;
    let received = 0;
    let lastEmit = 0;
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(part);
    let writeError = null;
    out.on('error', (e) => { writeError = e; });
    let stream = null;
    let lastChunkAt = Date.now();
    const idleTimer = setInterval(() => {
      if (stream && Date.now() - lastChunkAt > 60000) {
        stream.destroy(new Error('下载超时，请检查网络后重试'));
      }
    }, 5000);
    try {
      stream = Readable.fromWeb(res.body);
      for await (const chunk of stream) {
        lastChunkAt = Date.now();
        if (writeError) throw writeError;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.length;
        hash.update(buf);
        if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
        const now = Date.now();
        if (now - lastEmit > 220) {
          lastEmit = now;
          this.emit('progress', {
            received, total,
            percent: total ? Math.min(99, Math.round(received / total * 100)) : 0,
            phase: 'download',
          });
        }
      }
      if (writeError) throw writeError;
      await new Promise((resolve, reject) => {
        out.once('finish', resolve);
        out.once('error', reject);
        out.end();
      });
    } catch (e) {
      if (stream && typeof stream.destroy === 'function') stream.destroy();
      out.destroy();
      await fsp.rm(part, { force: true }).catch(() => {});
      throw new Error('下载更新包中断：' + ((e && e.message) || '网络错误'));
    } finally {
      clearInterval(idleTimer);
    }

    const actual = hash.digest('hex');
    if (latest.asset.size && received !== latest.asset.size) {
      await fsp.rm(part, { force: true }).catch(() => {});
      throw new Error('更新包大小不对，可能没有下载完整，请重试');
    }
    if (latest.asset.digest && actual !== latest.asset.digest) {
      await fsp.rm(part, { force: true }).catch(() => {});
      throw new Error('更新包校验失败，文件可能损坏，请重试');
    }
    await fsp.rm(target, { force: true }).catch(() => {});
    await fsp.rename(part, target);
    this.emit('progress', { received, total: total || received, percent: 100, phase: 'done' });
    this._downloaded = { path: target, name: latest.asset.name, size: received, sha256: actual, cached: false };
    return this._downloaded;
  }

  async install() {
    if (!this.isInstalled()) {
      const e = new Error('当前是开发版或绿色版，自动覆盖安装只支持安装版；请到 GitHub Releases 下载新版');
      e.code = 'NOT_INSTALLED';
      e.releaseUrl = this._latest && this._latest.releaseUrl;
      throw e;
    }
    if (!this._downloaded || !this._downloaded.path) throw new Error('请先下载更新包');
    const installer = path.resolve(this._downloaded.path);
    const cacheRoot = path.resolve(this.cacheDir) + path.sep;
    if (!installer.startsWith(cacheRoot) || !fs.existsSync(installer)) {
      throw new Error('更新包位置异常，请重新下载');
    }
    if (!fs.existsSync(this.appExe)) throw new Error('找不到当前程序，无法自动安装');

    const logFile = path.join(this.cacheDir, 'update.log');
    const readyFile = path.join(this.cacheDir, 'helper.ready');
    const scriptFile = path.join(this.cacheDir, 'run-update.ps1');
    const launcherFile = path.join(this.cacheDir, 'run-update.vbs');
    const script = buildHelperScript({
      pid: process.pid,
      installer,
      appExe: this.appExe,
      installDir: this.installDir,
      logFile,
      readyFile,
      expectedVersion: this._latest ? this._latest.latestVersion : '',
    });
    const launcher = buildLauncherScript({
      scriptFile,
      powershell: process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe',
    });
    const wscript = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'wscript.exe')
      : 'wscript.exe';
    if (!fs.existsSync(wscript)) throw new Error('找不到 Windows 脚本宿主 wscript.exe，无法启动更新助手');

    await fsp.mkdir(this.cacheDir, { recursive: true });
    await fsp.writeFile(scriptFile, '\uFEFF' + script, 'utf8');
    // WSH 默认按 ANSI 读取 .vbs；安装路径/用户名可能含中文，必须写 UTF-16LE BOM。
    await fsp.writeFile(launcherFile, '\uFEFF' + launcher, 'utf16le');
    await fsp.writeFile(logFile, '', 'utf8').catch(() => {});
    await fsp.rm(readyFile, { force: true }).catch(() => {});

    let child = null;
    let launchError = null;
    try {
      child = spawn(wscript, ['//nologo', launcherFile], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        cwd: this.cacheDir,
      });
    } catch (e) {
      launchError = e;
    }
    if (child) {
      child.once('error', (e) => { launchError = e; });
      child.unref();
    }
    const ready = await waitForFile(readyFile, 10000);
    if (!ready) {
      const reason = launchError ? ('：' + launchError.message) : '';
      throw new Error('更新助手没有启动，软件不会退出；请重试，或到 GitHub Releases 手动下载安装包' + reason);
    }
    return {
      ok: true,
      version: this._latest ? this._latest.latestVersion : '',
      installer,
      helperPid: child ? child.pid : 0,
      logFile,
      readyFile,
      message: '正在关闭软件并安装更新，安装完成后会自动重新打开',
    };
  }
}

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 1000);
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await sleep(100);
  }
  return fs.existsSync(file);
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

module.exports = {
  Updater, REPO, APP_NAME, CACHE_DIR,
  parseVersion, compareVersion, buildHelperScript, buildLauncherScript, assertSafeAsset, formatBytes,
};
