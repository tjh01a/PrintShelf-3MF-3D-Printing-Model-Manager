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
/**
 * 多连接分片下载。
 * 实测（国内家宽，同一时刻并排跑）：单连接持续 20s 只能拿到 1.8MB（≈0.09MB/s），
 * 4~6 条并发能到 1MB/s 以上，整包 83MB 从 15 分钟降到 1~2 分钟。
 * GitHub 限制的是「每条连接」，不是总量，所以分片是这类网络下唯一有效的提速手段。
 */
const PARALLEL_CONNECTIONS = 6;
const PARALLEL_MIN_BYTES = 8 * 1024 * 1024;
const PARALLEL_SLICE_BYTES = 4 * 1024 * 1024;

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
    if (typeof this.fetchImpl !== 'function') throw new Error('当前环境不支持网络请求');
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
    // 注意：当前版本自己的 .part 要留着 —— 那是断点续传的起点。
    try {
      for (const name of await fsp.readdir(this.cacheDir)) {
        if (name !== latest.asset.name && name !== latest.asset.name + '.part'
          && /^3MF-Model-Manager-.*-setup\.exe(?:\.part)?$/i.test(name)) {
          await fsp.rm(path.join(this.cacheDir, name), { force: true }).catch(() => {});
        }
      }
    } catch (_) { /* 清不掉不影响下载 */ }

    const total = Number(latest.asset.size) || 0;
    // 最多续传重试 2 轮：慢网/移动热点断流很常见，重头下 83MB 才是真正的痛点。
    const MAX_ATTEMPTS = 3;
    let lastErr = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let startAt = 0;
      try {
        const st = await fsp.stat(part);
        startAt = st.size;
      } catch (_) { startAt = 0; }
      if (total && startAt >= total) {
        // 上次其实已经下完，只是没改名（异常退出），直接进入校验
        startAt = total;
      } else if (startAt > 0) {
        this.emit('progress', {
          received: startAt, total, percent: total ? Math.min(99, Math.round(startAt / total * 100)) : 0,
          phase: 'download', resumed: true,
        });
      }

      if (startAt < total || !total) {
        try {
          // GitHub 对单条连接限速很死（实测国内单连接 ~0.08MB/s、6 条并发可到 ~1MB/s），
          // 大包优先走多连接分片；服务器不支持 Range 时自动回退单连接。
          if (total >= PARALLEL_MIN_BYTES) {
            await this._downloadParallel(candidates, part, total, startAt);
          } else {
            await this._downloadOnce(latest, candidates, part, startAt, total);
          }
        } catch (e) {
          lastErr = e;
          if (attempt < MAX_ATTEMPTS - 1) {
            await sleep(1200 * (attempt + 1));
            continue;
          }
          throw e;
        }
      }

      // 校验：大小 + SHA-256（大小在 total 未知时跳过）
      let sizeOk = true;
      try {
        const st = await fsp.stat(part);
        if (total && st.size !== total) sizeOk = false;
      } catch (_) { sizeOk = false; }
      if (!sizeOk) {
        await fsp.rm(part, { force: true }).catch(() => {});
        lastErr = new Error('更新包大小不对，可能没有下载完整，请重试');
        if (attempt < MAX_ATTEMPTS - 1) continue;
        throw lastErr;
      }
      const actual = await sha256File(part);
      if (latest.asset.digest && actual !== latest.asset.digest) {
        // 校验失败说明内容坏了（续传叠加错位/被篡改），只能整包重下
        await fsp.rm(part, { force: true }).catch(() => {});
        lastErr = new Error('更新包校验失败，文件可能损坏，请重试');
        if (attempt < MAX_ATTEMPTS - 1) continue;
        throw lastErr;
      }
      await fsp.rm(target, { force: true }).catch(() => {});
      await fsp.rename(part, target);
      const finalSize = (await fsp.stat(target)).size;
      this.emit('progress', { received: finalSize, total: finalSize, percent: 100, phase: 'done' });
      this._downloaded = { path: target, name: latest.asset.name, size: finalSize, sha256: actual, cached: false };
      return this._downloaded;
    }
    throw lastErr || new Error('下载更新包失败，请重试');
  }

  /**
   * 多连接分片下载：把 [startAt, total) 切成若干段，每段一条 Range 连接，
   * 各写各的临时文件，全部完成后按序拼成 part。任何一段断了只重试那一段。
   */
  async _downloadParallel(candidates, part, total, startAt) {
    // 先探测哪个候选地址真正支持 Range（206）
    let baseUrl = null;
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const r = await this.fetchImpl(candidate, {
          headers: {
            'User-Agent': 'PrintShelf/' + this.currentVersion,
            Accept: 'application/octet-stream',
            Range: 'bytes=0-1023',
          },
          redirect: 'follow',
        });
        const drop = () => { try { if (r && r.body && typeof r.body.cancel === 'function') r.body.cancel(); } catch (_) {} };
        if (r && r.status === 206) { drop(); baseUrl = candidate; break; }
        lastError = new Error('HTTP ' + (r ? r.status : 0));
        drop();
      } catch (e) {
        lastError = e;
      }
    }
    if (!baseUrl) {
      throw new Error('服务器不支持分片下载（' + ((lastError && lastError.message) || '未知原因') + '）');
    }

    const from = Math.max(0, Math.min(startAt, total));
    const partsDir = part + '.parts';
    await fsp.mkdir(partsDir, { recursive: true });

    // 切成 4MB 的小块放进队列，6 条连接谁先空出来谁取下一块。
    // 静态均分不行：实测 GitHub 各条连接速度差十几倍，慢的那条会把整体拖住。
    const blocks = [];
    for (let s = from; s < total; s += PARALLEL_SLICE_BYTES) {
      const e = Math.min(total - 1, s + PARALLEL_SLICE_BYTES - 1);
      blocks.push({
        i: blocks.length, start: s, end: e, len: e - s + 1, done: 0,
        file: path.join(partsDir, blocks.length + '.bin'),
      });
    }
    for (const b of blocks) {
      try {
        const st = await fsp.stat(b.file);
        b.done = st.size >= b.len ? b.len : 0;
      } catch (_) { b.done = 0; }
    }
    const workers = Math.max(1, Math.min(PARALLEL_CONNECTIONS, blocks.length));

    const state = { received: from + blocks.reduce((a, b) => a + b.done, 0), total };
    let lastEmit = 0;
    let lastSpeed = 0;
    // 5 秒滑动窗口：GitHub 是突发式给数据，按 1 秒算经常算出 0，看起来像卡死
    const samples = [{ t: Date.now(), b: state.received }];
    const emit = (force) => {
      const now = Date.now();
      if (!force && now - lastEmit < 220) return;
      lastEmit = now;
      samples.push({ t: now, b: state.received });
      while (samples.length > 2 && now - samples[0].t > 5000) samples.shift();
      const head = samples[0];
      const dt = (now - head.t) / 1000;
      const speed = dt >= 0.8 ? Math.max(0, (state.received - head.b) / dt) : lastSpeed;
      if (dt >= 0.8) lastSpeed = speed;
      const remain = Math.max(0, total - state.received);
      this.emit('progress', {
        received: state.received,
        total,
        percent: Math.min(99, Math.round(state.received / total * 100)),
        phase: 'download',
        parallel: workers,
        resumed: from > 0,
        bytesPerSec: Math.round(speed),
        etaSeconds: speed > 0 && remain ? Math.round(remain / speed) : 0,
      });
    };
    emit(true);
    const ticker = setInterval(() => emit(false), 300);

    const fetchBlock = async (b) => {
      const begin = b.start + b.done;
      if (begin > b.end) return;
      const res = await this.fetchImpl(baseUrl, {
        headers: {
          'User-Agent': 'PrintShelf/' + this.currentVersion,
          Accept: 'application/octet-stream',
          Range: 'bytes=' + begin + '-' + b.end,
        },
        redirect: 'follow',
      });
      if (!res || res.status !== 206) throw new Error('分片请求返回 HTTP ' + (res ? res.status : 0));
      if (!res.body) throw new Error('分片没有返回内容');
      const out = fs.createWriteStream(b.file, { flags: b.done > 0 ? 'a' : 'w' });
      let writeError = null;
      out.on('error', (e) => { writeError = e; });
      let lastChunkAt = Date.now();
      const idle = setInterval(() => {
        if (Date.now() - lastChunkAt > 30000) {
          try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel(); } catch (_) {}
        }
      }, 5000);
      try {
        const stream = Readable.fromWeb(res.body);
        for await (const chunk of stream) {
          lastChunkAt = Date.now();
          if (writeError) throw writeError;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const take = Math.min(buf.length, b.end + 1 - (b.start + b.done));
          if (take <= 0) break;
          const slice = take === buf.length ? buf : buf.subarray(0, take);
          b.done += slice.length;
          state.received += slice.length;
          if (!out.write(slice)) await new Promise((r) => out.once('drain', r));
        }
        if (writeError) throw writeError;
        await new Promise((resolve, reject) => {
          out.once('finish', resolve);
          out.once('error', reject);
          out.end();
        });
      } catch (e) {
        try { out.destroy(); } catch (_) {}
        // 已写入的字节留在块文件里，下一次重试从断点继续
        try { b.done = Math.min(b.len, (await fsp.stat(b.file)).size); } catch (_) { b.done = 0; }
        throw e;
      } finally {
        clearInterval(idle);
      }
    };

    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const b = blocks[cursor++];
        if (!b) return;
        if (b.done >= b.len) continue;
        let attempt = 0;
        while (b.done < b.len) {
          try {
            await fetchBlock(b);
          } catch (e) {
            if (++attempt > 3) {
              throw new Error('分片 ' + (b.i + 1) + '/' + blocks.length + ' 下载失败：' + ((e && e.message) || '网络错误'));
            }
            await sleep(700 * attempt);
          }
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: workers }, worker));
    } finally {
      clearInterval(ticker);
    }

    // 按序拼接：part 里可能已有 from 字节的前缀，用 append 接上
    const outPart = fs.createWriteStream(part, { flags: from > 0 ? 'a' : 'w' });
    try {
      for (const b of blocks) {
        for await (const chunk of fs.createReadStream(b.file)) {
          if (!outPart.write(chunk)) await new Promise((r) => outPart.once('drain', r));
        }
      }
      await new Promise((resolve, reject) => {
        outPart.once('finish', resolve);
        outPart.once('error', reject);
        outPart.end();
      });
    } catch (e) {
      try { outPart.destroy(); } catch (_) {}
      throw new Error('合并分片失败：' + ((e && e.message) || '磁盘错误'));
    }
    await fsp.rm(partsDir, { recursive: true, force: true }).catch(() => {});
    emit(true);
  }

  /**
   * 单轮下载：startAt>0 时用 Range 续传；服务端回 200（不支持 Range）就从头写。
   * 只负责把字节追加进 part，校验交给调用方。
   */
  async _downloadOnce(latest, candidates, part, startAt, total) {
    let res = null;
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const headers = { 'User-Agent': 'PrintShelf/' + this.currentVersion, Accept: 'application/octet-stream' };
        if (startAt > 0) headers.Range = 'bytes=' + startAt + '-';
        const r = await this.fetchImpl(candidate, { headers, redirect: 'follow' });
        if (r && (r.status === 206 || r.ok)) { res = r; break; }
        lastError = new Error('HTTP ' + (r ? r.status : 0));
      } catch (e) {
        lastError = e;
      }
    }
    if (!res) throw new Error('下载更新包失败：' + ((lastError && lastError.message) || '网络错误'));
    if (!res.body) throw new Error('下载更新包失败：服务器没有返回文件内容');

    // 206 = 服务器接受续传；200 = 忽略 Range，必须从 0 覆盖写
    const resumed = res.status === 206 && startAt > 0;
    const offset = resumed ? startAt : 0;
    const contentLen = Number(res.headers.get('content-length')) || 0;
    const expectTotal = total || (resumed ? startAt + contentLen : contentLen);

    let received = offset;
    let lastEmit = 0;
    let winMark = Date.now();
    let winBytes = received;
    let speed = 0;
    const out = fs.createWriteStream(part, resumed ? { flags: 'a' } : { flags: 'w' });
    let writeError = null;
    out.on('error', (e) => { writeError = e; });
    let stream = null;
    let lastChunkAt = Date.now();
    const idleTimer = setInterval(() => {
      // 30s 一个字节都没有就认为断流，交给外层续传重试
      if (stream && Date.now() - lastChunkAt > 30000) {
        stream.destroy(new Error('下载停滞超过 30 秒'));
      }
    }, 5000);
    try {
      stream = Readable.fromWeb(res.body);
      for await (const chunk of stream) {
        lastChunkAt = Date.now();
        if (writeError) throw writeError;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.length;
        if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
        const now = Date.now();
        if (now - lastEmit > 220) {
          lastEmit = now;
          const dt = (now - winMark) / 1000;
          if (dt >= 0.5) {
            speed = Math.max(0, (received - winBytes) / dt);
            winMark = now;
            winBytes = received;
          }
          const remain = expectTotal ? Math.max(0, expectTotal - received) : 0;
          this.emit('progress', {
            received, total: expectTotal,
            percent: expectTotal ? Math.min(99, Math.round(received / expectTotal * 100)) : 0,
            phase: 'download',
            resumed,
            bytesPerSec: Math.round(speed),
            etaSeconds: speed > 0 && remain ? Math.round(remain / speed) : 0,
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
      // 关键：断流时保留已写入的 .part，下一轮从断点继续，不重头下。
      throw new Error('下载中断：' + ((e && e.message) || '网络错误'));
    } finally {
      clearInterval(idleTimer);
    }
  }

  /**
   * 用本地已有的安装包（浏览器/下载工具下的）代替内置下载。
   * 仍然走同一套校验：文件名 → 版本 → 大小 → SHA-256。
   */
  async useLocalInstaller(filePath) {
    if (!this._latest) { try { await this.check(); } catch (_) { /* 离线也可用本地包 */ } }
    const p = path.resolve(String(filePath || ''));
    let st = null;
    try { st = await fsp.stat(p); } catch (_) { st = null; }
    if (!st || !st.isFile()) throw new Error('找不到这个安装包文件');
    const name = path.basename(p);
    const m = ASSET_RE.exec(name);
    if (!m) throw new Error('选择的文件不是本软件的安装包（文件名应为 3MF-Model-Manager-x.y.z-setup.exe）');
    const fileVersion = m[1];
    const latest = this._latest;
    const sameTarget = !!(latest && latest.latestVersion && compareVersion(fileVersion, latest.latestVersion) === 0);
    if (latest && latest.latestVersion && compareVersion(fileVersion, latest.latestVersion) < 0) {
      throw new Error('这个安装包是 v' + fileVersion + '，比最新版 v' + latest.latestVersion + ' 旧');
    }
    if (compareVersion(fileVersion, this.currentVersion) <= 0) {
      throw new Error('这个安装包版本（v' + fileVersion + '）不高于当前版本 v' + this.currentVersion);
    }
    if (sameTarget && latest.asset && latest.asset.size && st.size !== latest.asset.size) {
      throw new Error('安装包大小不对（' + st.size + ' 字节），可能没下载完整');
    }
    let digest = '';
    if (sameTarget && latest.asset && latest.asset.digest) {
      const actual = await sha256File(p);
      if (actual !== latest.asset.digest) throw new Error('安装包校验失败（SHA-256 不匹配），文件可能损坏或被改动');
      digest = actual;
    }
    this._downloaded = { path: p, name, size: st.size, sha256: digest, cached: true, external: true };
    this.emit('progress', { received: st.size, total: st.size, percent: 100, phase: 'done', cached: true, local: true });
    return {
      path: p, name, size: st.size, sizeText: formatBytes(st.size),
      version: fileVersion, verified: !!digest, external: true,
    };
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
    if (!fs.existsSync(installer)) {
      throw new Error('更新包不存在，请重新下载');
    }
    if (this._downloaded.external) {
      // 用户自己选的安装包：只接受严格的 setup 文件名，避免把任意 exe 当安装器跑
      if (!ASSET_RE.test(path.basename(installer))) throw new Error('更新包位置异常，请重新选择安装包');
    } else if (!installer.startsWith(cacheRoot)) {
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
