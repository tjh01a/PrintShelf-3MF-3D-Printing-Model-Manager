'use strict';
/**
 * ffmpeg 探测与按需下载模块（纯 Node，不依赖 electron）。
 * 供拓竹 H2D / X1 / X2D 等走 RTSPS 322（H.264）的机型使用；
 * 默认不把 ffmpeg 打进安装包，按「本地已下载 → 随包内置 → 系统 PATH」查找。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');
const AdmZip = require('adm-zip');
const cpaths = require('./paths');

const DEFAULT_WIN_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
const MAX_REDIRECTS = 5;
const EXE_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

let activeDownload = null;

function getLocalBinDir() {
  return path.join(cpaths.getDataDir(), 'bin');
}

function getLocalFfmpegPath() {
  return path.join(getLocalBinDir(), EXE_NAME);
}

function getBundledFfmpegPath() {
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

/** 按优先级查找可用的 ffmpeg。 */
function findFfmpeg() {
  const local = getLocalFfmpegPath();
  if (existsFile(local)) return { available: true, path: local, source: 'local' };
  const bundled = getBundledFfmpegPath();
  if (existsFile(bundled)) return { available: true, path: bundled, source: 'bundled' };
  const sys = findInSystemPath();
  if (sys) return { available: true, path: sys, source: 'system' };
  return { available: false, path: '', source: '' };
}

/** 判断打印机是否属于走 RTSPS 322 的拓竹新机型（H2D / X1 / X2D / P2S 等）。 */
function isRtspBambuModel(printer) {
  if (!printer || printer.kind !== 'bambu') return false;
  const text = `${printer.model || ''} ${printer.name || ''}`;
  return /(?:\bh2[ds]?\b|\bx1[ce]?\b|\bx2d?\b|\bp2s\b)/i.test(text);
}

/** 从 URL 下载到文件，支持重定向与进度回调。 */
function downloadFile(url, destPath, { onProgress, timeoutMs = 180000, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      return reject(new Error('下载重定向次数过多'));
    }
    let parsed;
    try { parsed = new URL(String(url)); } catch (_) {
      return reject(new Error('下载地址无效：' + url));
    }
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
        ws.close(() => {
          if (!settled) { settled = true; resolve({ destPath, receivedBytes, totalBytes }); }
        });
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch (_) {}
      fail(new Error('下载超时，请检查网络或代理后重试'));
    });
    req.on('error', (e) => fail(new Error('下载中断：' + e.message)));
  });
}

/** 从 zip 包中只提取 ffmpeg(.exe) 到目标目录（原子替换）。 */
function extractFfmpegFromZip(zipPath, targetExePath) {
  const zip = new AdmZip(zipPath);
  const entry = zip.getEntries().find((e) => {
    const n = String(e.entryName || '').replace(/\\/g, '/').toLowerCase();
    return !e.isDirectory && (n.endsWith('/bin/' + EXE_NAME.toLowerCase()) || n === EXE_NAME.toLowerCase());
  });
  if (!entry) throw new Error('压缩包中未找到 ' + EXE_NAME);
  const data = entry.getData();
  if (!data || data.length < 1024) throw new Error('解压出的 ' + EXE_NAME + ' 文件异常');
  const tmpPath = targetExePath + '.tmp';
  fs.mkdirSync(path.dirname(targetExePath), { recursive: true });
  fs.writeFileSync(tmpPath, data);
  try {
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o755);
  } catch (_) {}
  try { if (fs.existsSync(targetExePath)) fs.unlinkSync(targetExePath); } catch (_) {}
  fs.renameSync(tmpPath, targetExePath);
  return targetExePath;
}

/**
 * 下载并安装 ffmpeg 到数据目录 bin/ffmpeg.exe。
 * 并发调用时复用同一个下载 Promise，避免重复下载。
 */
function downloadFfmpeg({ url = DEFAULT_WIN_URL, onProgress, timeoutMs = 180000 } = {}) {
  if (process.platform !== 'win32' && url === DEFAULT_WIN_URL) {
    return Promise.reject(new Error('当前系统请通过包管理器安装 ffmpeg（例如 brew install ffmpeg）'));
  }
  const existing = findFfmpeg();
  if (existing.available) {
    if (typeof onProgress === 'function') {
      onProgress({ phase: 'done', percent: 100, path: existing.path, source: existing.source });
    }
    return Promise.resolve({ ok: true, ...existing });
  }
  if (activeDownload) return activeDownload;

  const binDir = getLocalBinDir();
  const zipPath = path.join(binDir, 'ffmpeg-download.zip.part');
  const exePath = getLocalFfmpegPath();

  activeDownload = (async () => {
    try {
      fs.mkdirSync(binDir, { recursive: true });
      if (typeof onProgress === 'function') onProgress({ phase: 'downloading', percent: 0, receivedBytes: 0, totalBytes: 0 });
      await downloadFile(url, zipPath, { onProgress, timeoutMs });
      if (typeof onProgress === 'function') onProgress({ phase: 'extracting', percent: 99 });
      extractFfmpegFromZip(zipPath, exePath);
      if (typeof onProgress === 'function') onProgress({ phase: 'done', percent: 100, path: exePath, source: 'local' });
      return { ok: true, available: true, path: exePath, source: 'local' };
    } catch (e) {
      const msg = (e && e.message) || 'ffmpeg 下载失败';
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

module.exports = {
  findFfmpeg,
  downloadFfmpeg,
  extractFfmpegFromZip,
  isDownloading,
  isRtspBambuModel,
  getLocalFfmpegPath,
  DEFAULT_WIN_URL,
};
