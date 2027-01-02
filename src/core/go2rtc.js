'use strict';
/**
 * go2rtc 探测、按需下载与本机托管模块（纯 Node，不依赖 electron）。
 * 供拓竹 H2D / X1 / X2D / P2S 等 RTSPS 322（H.264）机型提供低延迟流畅视频流：
 *   - 仅绑定 127.0.0.1 随机空闲端口，不暴露局域网
 *   - 默认不打进安装包，用户点击「下载流畅播放器」后下载官方 go2rtc_win64.zip（约 5 MB）
 *   - 同时提供 WebRTC (/api/webrtc) 与 fMP4 (/api/stream.mp4) 两种播放端点
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, execFileSync } = require('child_process');
const AdmZip = require('adm-zip');
const cpaths = require('./paths');
const { buildRtspUrl, DEFAULT_RTSP_PORT } = require('./camera-rtsp');

const DEFAULT_WIN_URL = 'https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_win64.zip';
const MAX_REDIRECTS = 5;
const EXE_NAME = process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';

let activeDownload = null;
let serverState = null; // { proc, port, baseUrl, readyPromise }

function getLocalBinDir() {
  return path.join(cpaths.getDataDir(), 'bin');
}

function getLocalGo2rtcPath() {
  return path.join(getLocalBinDir(), EXE_NAME);
}

function getBundledGo2rtcPath() {
  return path.join(cpaths.getProjectRoot(), 'resources', 'bin', EXE_NAME);
}

function existsFile(p) {
  try { return !!p && fs.statSync(p).isFile(); } catch (_) { return false; }
}

function findInSystemPath() {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [EXE_NAME], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = String(out || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return existsFile(first) ? first : '';
  } catch (_) {
    return '';
  }
}

function findGo2rtc() {
  const local = getLocalGo2rtcPath();
  if (existsFile(local)) return { available: true, path: local, source: 'local' };
  const bundled = getBundledGo2rtcPath();
  if (existsFile(bundled)) return { available: true, path: bundled, source: 'bundled' };
  const sys = findInSystemPath();
  if (sys) return { available: true, path: sys, source: 'system' };
  return { available: false, path: '', source: '' };
}

function probeTcpPort(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const done = (ok, code = '') => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) {}
      resolve({ ok, code });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false, 'ETIMEDOUT'));
    sock.once('error', (e) => done(false, (e && e.code) || 'ERROR'));
    sock.connect(Number(port) || DEFAULT_RTSP_PORT, String(host || ''));
  });
}

function downloadFile(url, destPath, { onProgress, timeoutMs = 120000, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) return reject(new Error('下载重定向次数过多'));
    let parsed;
    try { parsed = new URL(String(url)); } catch (_) { return reject(new Error('下载地址无效')); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return reject(new Error('仅支持 http/https 下载地址'));
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const req = mod.get({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + (parsed.search || ''),
      headers: { 'User-Agent': 'PrintShelf-Desktop' },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadFile(nextUrl, destPath, { onProgress, timeoutMs, redirects: redirects + 1 })
          .then((v) => { if (!settled) { settled = true; resolve(v); } }, fail);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error('下载失败，HTTP ' + res.statusCode));
      }
      const totalBytes = Number(res.headers['content-length']) || 0;
      let receivedBytes = 0;
      let lastEmitAt = 0;
      const ws = fs.createWriteStream(destPath);
      ws.on('error', (e) => {
        try { req.destroy(); } catch (_) {}
        fail(new Error('写入临时文件失败：' + e.message));
      });
      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        const now = Date.now();
        if (typeof onProgress === 'function' && (now - lastEmitAt >= 150 || (totalBytes && receivedBytes >= totalBytes))) {
          lastEmitAt = now;
          const percent = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0;
          onProgress({ phase: 'downloading', percent, receivedBytes, totalBytes });
        }
      });
      res.pipe(ws);
      ws.on('finish', () => {
        ws.close(() => { if (!settled) { settled = true; resolve({ destPath, receivedBytes, totalBytes }); } });
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch (_) {}
      fail(new Error('下载超时，请检查网络或代理后重试'));
    });
    req.on('error', (e) => fail(new Error('下载中断：' + e.message)));
  });
}

function extractGo2rtcFromZip(zipPath, targetExePath) {
  const zip = new AdmZip(zipPath);
  const entry = zip.getEntries().find((e) => {
    const n = String(e.entryName || '').replace(/\\/g, '/').toLowerCase();
    return !e.isDirectory && (n === EXE_NAME.toLowerCase() || n.endsWith('/' + EXE_NAME.toLowerCase()));
  });
  if (!entry) throw new Error('压缩包中未找到 ' + EXE_NAME);
  const data = entry.getData();
  if (!data || data.length < 1024) throw new Error('解压出的 ' + EXE_NAME + ' 文件异常');
  const tmpPath = targetExePath + '.tmp';
  fs.mkdirSync(path.dirname(targetExePath), { recursive: true });
  fs.writeFileSync(tmpPath, data);
  try { if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o755); } catch (_) {}
  try { if (fs.existsSync(targetExePath)) fs.unlinkSync(targetExePath); } catch (_) {}
  fs.renameSync(tmpPath, targetExePath);
  return targetExePath;
}

function downloadGo2rtc({ url = DEFAULT_WIN_URL, onProgress, timeoutMs = 120000 } = {}) {
  if (process.platform !== 'win32' && url === DEFAULT_WIN_URL) {
    return Promise.reject(new Error('当前系统请手动安装 go2rtc 并加入 PATH'));
  }
  const existing = findGo2rtc();
  if (existing.available) {
    if (typeof onProgress === 'function') {
      onProgress({ phase: 'done', percent: 100, path: existing.path, source: existing.source });
    }
    return Promise.resolve({ ok: true, ...existing });
  }
  if (activeDownload) return activeDownload;

  const binDir = getLocalBinDir();
  const zipPath = path.join(binDir, 'go2rtc-download.zip.part');
  const exePath = getLocalGo2rtcPath();

  activeDownload = (async () => {
    try {
      fs.mkdirSync(binDir, { recursive: true });
      if (typeof onProgress === 'function') onProgress({ phase: 'downloading', percent: 0, receivedBytes: 0, totalBytes: 0 });
      await downloadFile(url, zipPath, { onProgress, timeoutMs });
      if (typeof onProgress === 'function') onProgress({ phase: 'extracting', percent: 99 });
      extractGo2rtcFromZip(zipPath, exePath);
      if (typeof onProgress === 'function') onProgress({ phase: 'done', percent: 100, path: exePath, source: 'local' });
      return { ok: true, available: true, path: exePath, source: 'local' };
    } catch (e) {
      const msg = (e && e.message) || 'go2rtc 下载失败';
      if (typeof onProgress === 'function') onProgress({ phase: 'error', percent: 0, message: msg });
      throw e;
    } finally {
      try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (_) {}
      activeDownload = null;
    }
  })();

  return activeDownload;
}

function isDownloading() {
  return !!activeDownload;
}

function getFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function httpRequest(url, method = 'GET', timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + (u.search || ''),
      method,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

function buildConfigYaml(apiPort, webrtcPort) {
  return [
    'api:',
    `  listen: "127.0.0.1:${apiPort}"`,
    '  origin: "*"',
    'rtsp:',
    '  listen: ""',
    'webrtc:',
    `  listen: "127.0.0.1:${webrtcPort}"`,
    'log:',
    '  level: "warn"',
    '',
  ].join('\n');
}

function safeStreamName(raw) {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  return s || 'cam';
}

function stopServer() {
  if (!serverState) return;
  const st = serverState;
  serverState = null;
  if (st.proc) {
    try { st.proc.kill('SIGTERM'); } catch (_) {}
  }
}

process.once('exit', stopServer);

async function ensureServer() {
  const bin = findGo2rtc();
  if (!bin.available) return { ok: false, needGo2rtc: true, error: '尚未安装 go2rtc 解码器' };
  if (serverState && serverState.proc && !serverState.proc.killed) {
    try {
      await serverState.readyPromise;
      return { ok: true, baseUrl: serverState.baseUrl, port: serverState.port };
    } catch (_) {
      stopServer();
    }
  }

  const apiPort = await getFreeLocalPort();
  const webrtcPort = await getFreeLocalPort();
  const binDir = getLocalBinDir();
  fs.mkdirSync(binDir, { recursive: true });
  const cfgPath = path.join(binDir, 'go2rtc.yaml');
  fs.writeFileSync(cfgPath, buildConfigYaml(apiPort, webrtcPort), 'utf8');

  const baseUrl = `http://127.0.0.1:${apiPort}`;
  let stderr = '';
  const proc = spawn(bin.path, ['-config', cfgPath], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  proc.stderr.on('data', (d) => { if (stderr.length < 1500) stderr += String(d || ''); });
  proc.on('close', () => {
    if (serverState && serverState.proc === proc) serverState = null;
  });

  const readyPromise = (async () => {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      if (proc.exitCode != null) {
        throw new Error('go2rtc 启动失败：' + (stderr.trim().split(/\r?\n/).pop() || ('exit ' + proc.exitCode)));
      }
      try {
        const r = await httpRequest(`${baseUrl}/api/streams`, 'GET', 1000);
        if (r.status === 200) return true;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('go2rtc 启动超时');
  })();

  serverState = { proc, port: apiPort, baseUrl, readyPromise };
  try {
    await readyPromise;
    return { ok: true, baseUrl, port: apiPort };
  } catch (e) {
    stopServer();
    return { ok: false, error: (e && e.message) || 'go2rtc 启动失败' };
  }
}

async function ensureStream({ id, host, accessCode, port = DEFAULT_RTSP_PORT, rtspUrl = '' } = {}) {
  const targetHost = String(host || '').trim();
  const targetUrl = String(rtspUrl || '').trim() || (targetHost && accessCode ? buildRtspUrl(targetHost, accessCode, port) : '');
  if (!targetUrl) return { ok: false, error: '缺少打印机地址或访问码' };

  const srv = await ensureServer();
  if (!srv.ok) return srv;

  const streamName = 'ps_' + safeStreamName(id || targetHost);
  const putUrl = `${srv.baseUrl}/api/streams?name=${encodeURIComponent(streamName)}&src=${encodeURIComponent(targetUrl)}`;
  try {
    const r = await httpRequest(putUrl, 'PUT', 4000);
    if (r.status < 200 || r.status >= 300) {
      return { ok: false, error: `注册 go2rtc 流失败（HTTP ${r.status}）` };
    }
  } catch (e) {
    return { ok: false, error: '注册 go2rtc 流失败：' + ((e && e.message) || '未知错误') };
  }

  return {
    ok: true,
    baseUrl: srv.baseUrl,
    streamName,
    webrtcUrl: `${srv.baseUrl}/api/webrtc?src=${encodeURIComponent(streamName)}`,
    mp4Url: `${srv.baseUrl}/api/stream.mp4?src=${encodeURIComponent(streamName)}`,
    streamHtmlUrl: `${srv.baseUrl}/stream.html?src=${encodeURIComponent(streamName)}&mode=webrtc,mse`,
    wsUrl: srv.baseUrl.replace(/^http/, 'ws') + `/api/ws?src=${encodeURIComponent(streamName)}`,
  };
}

module.exports = {
  findGo2rtc,
  downloadGo2rtc,
  extractGo2rtcFromZip,
  isDownloading,
  probeTcpPort,
  buildConfigYaml,
  safeStreamName,
  ensureServer,
  ensureStream,
  stopServer,
  getLocalGo2rtcPath,
  DEFAULT_WIN_URL,
};
