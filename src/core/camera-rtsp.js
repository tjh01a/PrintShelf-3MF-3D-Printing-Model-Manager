'use strict';
/**
 * 拓竹 H2D / X1 / X2D 等机型的 RTSPS 322 实时抽帧模块（纯 Node，依赖按需下载或系统 ffmpeg）。
 *
 * 原理：
 *   调用 ffmpeg 拉取 rtsps://bblp:<accessCode>@<ip>:322/streaming/live/1，
 *   按 ~3 fps 输出 MJPEG JPEG 帧到 stdout，解析 FF D8 FF .. FF D9 缓存最新一帧，
 *   直接复用现有 <img id="dh-camera">、旋转、镜像、截图、全屏与暂停 UI。
 */
const { spawn } = require('child_process');

const DEFAULT_RTSP_PORT = 322;
const LIVE_IDLE_MS = 30000;
const LIVE_CACHE_MS = 450;
const MAX_BUF_BYTES = 12 * 1024 * 1024;
const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

const streams = new Map();

function buildRtspUrl(host, accessCode, port = DEFAULT_RTSP_PORT) {
  const user = 'bblp';
  const pass = encodeURIComponent(String(accessCode || ''));
  return `rtsps://${user}:${pass}@${host}:${Number(port) || DEFAULT_RTSP_PORT}/streaming/live/1`;
}

function friendlyStderr(text) {
  const s = String(text || '');
  if (/401|Unauthorized|authentication failed/i.test(s)) return '访问码错误，或打印机未开启局域网模式 / 开发者模式';
  if (/Connection refused|ECONNREFUSED/i.test(s)) return '打印机 322 端口未开放（请确认已开启局域网模式）';
  if (/timed out|ETIMEDOUT/i.test(s)) return '连接打印机 RTSPS 322 超时（检查网络或公司 Wi-Fi 隔离）';
  if (/No route to host|EHOSTUNREACH/i.test(s)) return '无法访问打印机 IP，请检查是否同一网段';
  return '';
}

function failWaiters(state, error) {
  const list = state.waiters.splice(0);
  for (const w of list) {
    clearTimeout(w.timer);
    w.resolve({ ok: false, error });
  }
}

function stopRtsp(key) {
  const state = streams.get(key);
  if (!state) return;
  state.stopped = true;
  clearTimeout(state.idleTimer);
  if (state.proc) {
    try { state.proc.kill('SIGTERM'); } catch (_) {}
    state.proc = null;
  }
  failWaiters(state, '摄像头已停止');
  streams.delete(key);
}

function stopAllRtsp() {
  for (const key of Array.from(streams.keys())) stopRtsp(key);
}

process.once('exit', stopAllRtsp);

function startProc(state) {
  if (state.stopped || state.proc) return;
  const { host, accessCode, port, ffmpegPath, fps = 3 } = state.opts;
  const url = buildRtspUrl(host, accessCode, port);
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-tls_verify', '0',
    '-rw_timeout', '10000000',
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-probesize', '32768',
    '-analyzeduration', '1000000',
    '-i', url,
    '-vf', `fps=${fps},scale=960:-2`,
    '-q:v', '5',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
  ];

  let proc;
  try {
    proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    failWaiters(state, '启动 ffmpeg 失败：' + ((e && e.message) || '未知错误'));
    stopRtsp(state.key);
    return;
  }

  state.proc = proc;
  let buf = Buffer.alloc(0);
  let stderr = '';

  proc.stdout.on('data', (chunk) => {
    if (state.stopped) return;
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    if (buf.length > MAX_BUF_BYTES) {
      buf = buf.subarray(buf.length - MAX_BUF_BYTES);
    }
    for (;;) {
      const start = buf.indexOf(JPEG_SOI);
      if (start < 0) {
        if (buf.length > 2) buf = buf.subarray(buf.length - 2);
        break;
      }
      if (start > 0) buf = buf.subarray(start);
      const end = buf.indexOf(JPEG_EOI, 2);
      if (end < 0) break;
      const jpg = buf.subarray(0, end + 2);
      buf = buf.subarray(end + 2);
      state.latest = jpg;
      state.at = Date.now();
      const waiters = state.waiters.splice(0);
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve({ ok: true, frame: jpg, cached: false, source: 'bambu-rtsp' });
      }
    }
  });

  proc.stderr.on('data', (d) => {
    if (stderr.length < 2000) {
      stderr += String(d || '');
      state.lastStderr = stderr;
    }
  });

  proc.on('error', (e) => {
    if (state.stopped) return;
    failWaiters(state, 'ffmpeg 运行失败：' + ((e && e.message) || '未知错误'));
    if (state.proc === proc) state.proc = null;
    streams.delete(state.key);
  });

  proc.on('close', (code) => {
    if (state.stopped) return;
    const hint = friendlyStderr(stderr);
    const msg = hint || (code === 0 ? '摄像头流已结束' : 'RTSPS 解码连接中断（请确认已开启局域网模式 / 访问码正确）');
    failWaiters(state, msg);
    if (state.proc === proc) state.proc = null;
    streams.delete(state.key);
  });
}

function rtspLiveFrame(o = {}) {
  const host = String(o.host || '').trim();
  const accessCode = String(o.accessCode || '').trim();
  const port = Number(o.port) || DEFAULT_RTSP_PORT;
  const ffmpegPath = String(o.ffmpegPath || '').trim();
  if (!host) return Promise.resolve({ ok: false, error: '缺少打印机地址' });
  if (!accessCode) return Promise.resolve({ ok: false, error: '缺少访问码' });
  if (!ffmpegPath) return Promise.resolve({ ok: false, error: '缺少 ffmpeg 解码器', needFfmpeg: true });

  const key = `${host}:${port}`;
  let state = streams.get(key);
  if (!state || state.stopped || state.opts.accessCode !== accessCode || state.opts.ffmpegPath !== ffmpegPath) {
    if (state) stopRtsp(key);
    state = {
      key,
      opts: { host, accessCode, port, ffmpegPath, fps: Number(o.fps) || 3 },
      proc: null,
      latest: null,
      at: 0,
      waiters: [],
      idleTimer: null,
      stopped: false,
    };
    streams.set(key, state);
    startProc(state);
  }

  clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => stopRtsp(key), LIVE_IDLE_MS);

  if (state.latest && Date.now() - state.at < LIVE_CACHE_MS) {
    return Promise.resolve({ ok: true, frame: state.latest, cached: true, source: 'bambu-rtsp' });
  }

  return new Promise((resolve) => {
    const w = { resolve, timer: null };
    w.timer = setTimeout(() => {
      const i = state.waiters.indexOf(w);
      if (i >= 0) state.waiters.splice(i, 1);
      const lastErr = String(state.lastStderr || '').trim();
      const hint = friendlyStderr(lastErr) || (lastErr ? lastErr.split(/\r?\n/).pop().slice(0, 140) : '');
      // 长时间无新帧时回收卡死的 ffmpeg 子进程，下一轮干净重连
      if (!state.latest || Date.now() - state.at > 15000) stopRtsp(key);
      resolve({
        ok: false,
        error: hint ? ('RTSPS 超时：' + hint) : 'RTSPS 等待画面超时（请确认局域网模式已开启且无网络隔离）',
      });
    }, 15000);
    state.waiters.push(w);
  });
}

module.exports = {
  buildRtspUrl,
  friendlyStderr,
  rtspLiveFrame,
  stopRtsp,
  stopAllRtsp,
  DEFAULT_RTSP_PORT,
};
