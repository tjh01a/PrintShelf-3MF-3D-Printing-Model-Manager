'use strict';
/**
 * 通用摄像头取帧（HTTP）：快造 U1 与「自己填地址」的机器都走这里。
 *
 * 为什么单独一个文件：camera.js 是拓竹 TCP 6000 的协议实现（80 字节鉴权包、
 * 帧头解析），逻辑完全不同；混在一起会让两边都难改。
 *
 * U1 的画面来源有两条，按优先级：
 *   1) 用户在设备「编辑」里显式填的摄像头地址（快照或 MJPEG 流）
 *   2) Moonraker 配置过的 webcam（/server/webcams/list 里的 snapshot_url）
 *   3) 出厂 camera 目录里的 monitor.jpg（U1 打印时自己写的实时快照）
 *
 * 第 3 条是实测确认的（2026-11-19，U1 192.168.1.100）：
 *   /server/files/list?root=camera → monitor.jpg，JPEG 58 KB；
 *   若文件 mtime 明显落后于当前时间，说明画面是旧的，用 staleSec 如实告诉界面。
 */
const http = require('http');
const https = require('https');

const MAX_SNAPSHOT = 12 * 1024 * 1024;
// 最近一帧内容缓存：U1 的 monitor.jpg 偶尔「内容更新了但 modified 没变」，
// 只看时间戳会把实时画面误判成几小时前的旧图。用内容是否变化来定新鲜度。
const LAST_FRAME = new Map();   // key -> { buf, at }
const MAX_CACHE = 8;
// 探测失败的候选地址缓存 60 秒，避免每 1.2 秒都去撞一遍 502
const FAILED_URLS = new Map();  // url -> 失败截止时间(ms)
// Moonraker 的 webcam 列表只给相对路径；U1 实际由 nginx 在 80 端口代理，
// 不能拿 Moonraker 的 7125 去拼，否则会 404。这里记住已验证可用的地址。
const WEBCAM_URLS = new Map();  // host:port -> { url, at }
const WEBCAM_MISS = new Map();  // host:port -> 失败截止时间(ms)，避免每帧都问一次 Moonraker
const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

/** 从 MJPEG 流里截出第一帧完整 JPEG；纯快照则原样返回 */
function firstJpeg(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const start = buf.indexOf(JPEG_SOI);
  if (start < 0) return null;
  const end = buf.indexOf(JPEG_EOI, start + 2);
  if (end < 0) return null;
  return buf.subarray(start, end + 2);
}

/**
 * 取一个 HTTP 地址的一帧。
 * 支持 image/jpeg 快照与 multipart/x-mixed-replace（MJPEG）：
 * MJPEG 不会结束，读到第一帧的 FFD9 就主动断开。
 */
function httpFrame(url, timeout = 8000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(String(url)); } catch (_) { return resolve({ ok: false, error: '摄像头地址格式不对：' + url }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return resolve({ ok: false, error: '摄像头地址只支持 http / https' });
    }
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };

    const req = mod.get({
      host: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      timeout,
      rejectUnauthorized: false,
      headers: { Accept: 'image/jpeg, multipart/x-mixed-replace, */*' },
    }, (res) => {
      if (res.statusCode >= 400) {
        res.resume();
        return done({ ok: false, error: '摄像头返回 HTTP ' + res.statusCode });
      }
      const ct = String(res.headers['content-type'] || '');
      const isMjpeg = /multipart|x-mixed-replace/i.test(ct);
      const chunks = [];
      let size = 0;
      let finished = false;
      let lastByte = -1;   // 跨 chunk 的 FFD9 兜底，避免 MJPEG 等到超时

      const finish = () => {
        if (finished) return;
        finished = true;
        // 只在收尾时 concat 一次：以前每个 chunk 都 concat，MJPEG 流会退化成 O(n²)。
        const all = Buffer.concat(chunks, size);
        const jpg = isMjpeg ? firstJpeg(all) : (firstJpeg(all) || null);
        try { req.destroy(); } catch (_) { /* 已断开 */ }
        if (!jpg) return done({ ok: false, error: '这个地址返回的不是 JPEG 画面' });
        done({ ok: true, frames: [jpg], contentType: ct });
      };

      res.on('data', (c) => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        chunks.push(buf);
        size += buf.length;
        if (size > MAX_SNAPSHOT) { finish(); return; }
        // MJPEG：逐 chunk 查尾标记即可，不必把已收字节反复 concat。
        // 跨 chunk 的 FFD9 由 end/finish 时的整包 firstJpeg 兜住。
        if (isMjpeg && (buf.indexOf(JPEG_EOI) >= 0 || (lastByte === 0xff && buf[0] === 0xd9))) finish();
        if (buf.length) lastByte = buf[buf.length - 1];
      });
      res.on('end', finish);
      res.on('error', () => done({ ok: false, error: '摄像头连接中断' }));
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch (_) { /* 忽略 */ }
      done({ ok: false, error: '摄像头超时（' + Math.round(timeout / 1000) + ' 秒）' });
    });
    req.on('error', (e) => done({ ok: false, error: '连不上摄像头：' + e.message }));
  });
}

const NON_IMAGE_STREAM_RE = /(?:\/webrtc(?:[/?#]|$)|\/whep(?:[/?#]|$)|\/whip(?:[/?#]|$)|\.m3u8(?:[?#]|$)|\/hls(?:[/?#]|$)|\/embed(?:[/?#]|$)|iframe|^rtsps?:|\.flv(?:[?#]|$)|\/screen\/)/i;

/** 判断地址是否属于 WebRTC / HLS / 屏幕 / RTSP / FLV 等无法被 <img> 或 JPEG 取帧直接使用的流 */
function isNonImageStreamUrl(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  return NON_IMAGE_STREAM_RE.test(s);
}

/** 判断地址是否是浏览器 <img> 可直接持续解码的 MJPEG 流 */
function isDirectMjpegUrl(url) {
  const s = String(url || '').trim();
  if (!s || isNonImageStreamUrl(s)) return false;
  return /(?:\.mjpe?g(?:$|[?#])|action=stream|[?&]stream(?:=|&|$)|multipart|x-mixed-replace)/i.test(s)
    || /\/stream(?:[/?#]|$)/i.test(s);
}

/**
 * Moonraker webcam 的 snapshot_url 只给相对路径，实际可能由 nginx 的 80 端口
 * 或 Moonraker 自己代理。U1 实测是 80；按「80 → Moonraker 端口 → 常见 4408」依次试，
 * 避免每帧都撞错端口；同时过滤 WebRTC/HLS/屏幕等非图片流。
 */
function webcamSnapshotCandidates(cam, host, port) {
  const snapRaw = String((cam && cam.snapshot_url) || '').trim();
  const streamRaw = String((cam && cam.stream_url) || '').trim();
  const rawList = [];
  if (snapRaw && !isNonImageStreamUrl(snapRaw)) rawList.push(snapRaw);
  if (streamRaw && !isNonImageStreamUrl(streamRaw)) rawList.push(streamRaw);
  // 部分固件（如快造 U1）只暴露 /webcam/webrtc，没有 snapshot_url，补常见快照路径兜底
  if (!rawList.length && /\/webcam(?:[/?#]|$)/i.test(streamRaw)) {
    rawList.push('/webcam/?action=snapshot', '/webcam/?action=stream');
  }
  const out = [];
  const seen = new Set();
  const push = (u) => { if (u && !seen.has(u) && !isNonImageStreamUrl(u)) { seen.add(u); out.push(u); } };
  for (const raw of rawList) {
    if (/^https?:\/\//i.test(raw)) { push(raw); continue; }
    const pathPart = raw.startsWith('/') ? raw : '/' + raw;
    push('http://' + host + pathPart);
    push('http://' + host + ':' + port + pathPart);
    push('http://' + host + ':4408' + pathPart);
  }
  return out;
}

function pickSnapshotWebcam(cams) {
  const list = (Array.isArray(cams) ? cams : []).filter((c) => c && c.enabled !== false);
  // /screen/ 是打印机屏幕，不是摄像头画面；同时跳过 WebRTC/HLS 等非图片流。
  const snap = list.find((c) => c.snapshot_url && !isNonImageStreamUrl(c.snapshot_url));
  if (snap) return snap;
  return list.find((c) => c.stream_url && !isNonImageStreamUrl(c.stream_url)) || null;
}

/** 只取 Moonraker webcam 的实时快照；拿不到返回 ok:false，交给主动抓拍兜底。 */
async function snapmakerWebcamFrame(o = {}) {
  const host = String(o.host || '');
  const port = Number(o.port) || 7125;
  if (!host) return { ok: false, error: '缺少打印机地址' };
  const key = host + ':' + port;
  const now = Date.now();
  if ((WEBCAM_MISS.get(key) || 0) > now) return { ok: false, error: '摄像头快照暂不可用' };

  const known = WEBCAM_URLS.get(key);
  if (known && now - known.at < 5 * 60 * 1000) {
    const r0 = await httpFrame(known.url, 3500);
    if (r0.ok) return { ok: true, frames: r0.frames, source: 'u1-webcam', staleSec: 0, static: false, url: known.url };
    WEBCAM_URLS.delete(key);
  }

  let cams = [];
  try {
    const Moonraker = require('./moonraker');
    cams = await new Moonraker({ host, port }).webcams();
  } catch (_) {
    WEBCAM_MISS.set(key, now + 30000);
    return { ok: false, error: 'Moonraker 没有返回摄像头配置' };
  }
  const cam = pickSnapshotWebcam(cams);
  if (!cam) {
    WEBCAM_MISS.set(key, now + 60000);
    return { ok: false, error: 'Moonraker 没有配置可用的摄像头快照' };
  }

  for (const url of webcamSnapshotCandidates(cam, host, port)) {
    if ((FAILED_URLS.get(url) || 0) > now) continue;
    const r = await httpFrame(url, 3500);
    if (r.ok) {
      WEBCAM_URLS.set(key, { url, at: now });
      return { ok: true, frames: r.frames, source: 'u1-webcam', staleSec: 0, static: false, url };
    }
    FAILED_URLS.set(url, now + 60000);
  }
  WEBCAM_MISS.set(key, now + 60000);
  return { ok: false, error: '摄像头快照地址连不上' };
}

/** 绝对化 Moonraker 返回的相对 snapshot_url */
function resolveUrl(raw, host, port = 7125) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('/')) return 'http://' + host + ':' + port + s;
  return 'http://' + host + ':' + port + '/' + s;
}

/**
 * 快造 U1 取一帧。
 * @param {{host:string, cameraUrl?:string, port?:number}} o
 * @returns {Promise<{ok:boolean, frames?:Buffer[], staleSec?:number, source?:string, error?:string}>}
 */
async function snapmakerFrame(o = {}) {
  const host = String(o.host || '');
  const port = Number(o.port) || 7125;
  if (!host) return { ok: false, error: '缺少打印机地址' };

  // 1) 用户显式填的地址优先
  if (o.cameraUrl) {
    const r = await httpFrame(o.cameraUrl);
    return r.ok ? { ok: true, frames: r.frames, source: 'url', staleSec: 0 } : r;
  }

  const Moonraker = require('./moonraker');
  const mk = new Moonraker({ host, port });
  const safeCameraPath = Moonraker.safeCameraPath;

  // 2) Moonraker 里配置过的 webcam（U1 的 nginx 在 80 端口代理真实画面）
  const webcam = await snapmakerWebcamFrame({ host, port });
  if (webcam.ok) return webcam;

  // 3) 常见 mjpg-streamer 地址。U1 机器里的 /webcam/ 常被 nginx 反代到未启动的
  //    摄像头服务（502），但用户可能在固件里打开过，试试总比一直拿旧图好。
  for (const url of [
    'http://' + host + '/webcam/?action=snapshot',
    'http://' + host + '/webcam/?action=stream',
    'http://' + host + ':8080/?action=snapshot',
    'http://' + host + ':8080/?action=stream',
  ]) {
    if ((FAILED_URLS.get(url) || 0) > Date.now()) continue;
    const r = await httpFrame(url, 3500);
    if (r.ok) return { ok: true, frames: r.frames, source: 'url', staleSec: 0, url };
    FAILED_URLS.set(url, Date.now() + 60000);
  }

  // 4) camera/monitor.jpg（U1 写的静态快照，可能停更）
  try {
    const files = (await mk.cameraFiles()).filter((f) => {
      const p = safeCameraPath(f && f.path);
      return p && /\.jpe?g$/i.test(p);
    });
    if (!files.length) return { ok: false, error: '打印机上没有找到摄像头画面（camera 目录为空）' };
    const preferred = files.find((f) => /monitor\.jpg$/i.test(f.path)) || files[0];
    // 再用规范化的相对路径取文件：设备返回的 .. / 绝对路径一律拒绝。
    const rel = safeCameraPath(preferred.path);
    if (!rel) return { ok: false, error: '摄像头文件路径不合法，已拒绝访问' };
    const r = await mk.fileBuffer(rel);
    const jpg = firstJpeg(r.buffer);
    if (!jpg) return { ok: false, error: '取到的文件不是 JPEG 画面' };

    const key = host + '|' + preferred.path;
    const prev = LAST_FRAME.get(key);
    const now = Date.now();
    const fileAt = Number(preferred.modified || 0) * 1000;
    const fileAtOk = fileAt > 0 && fileAt <= now + 60000;
    const first = !prev;
    const changed = !prev || !prev.buf.equals(jpg);
    LAST_FRAME.set(key, { buf: jpg, at: now });
    if (LAST_FRAME.size > MAX_CACHE) LAST_FRAME.delete(LAST_FRAME.keys().next().value);

    // 新鲜度不能只看「这次和上次字节是否一样」：
    //   · 首次抓到一张 4 小时前的黑图，若按 now 算就会显示 0 秒，用户误以为是实时；
    //   · 文件 mtime 在部分固件上不更新，但内容会变，这时又不能只信 mtime。
    // 规则：首次抓取 → 信文件 mtime；内容变了 → 信这次抓取；内容没变 → 信文件 mtime。
    let lastAt;
    if (first) lastAt = fileAtOk ? fileAt : now;
    else if (changed) lastAt = now;
    else lastAt = fileAtOk ? fileAt : prev.at;
    const ageSec = Math.max(0, Math.round((now - lastAt) / 1000));
    return {
      ok: true, frames: [jpg], source: 'moonraker-camera',
      staleSec: ageSec, static: true, path: rel,
    };
  } catch (e) {
    return { ok: false, error: '取摄像头画面失败：' + ((e && e.message) || String(e)) };
  }
}

// ---------------------------------------------------------------------------
// U1 主动抓拍：解决「monitor.jpg 停更导致黑图」的根本办法
//
// 固件源码（Snapmaker/u1-klipper 的 extras/timelapse.py）里有一条 G-code：
//   TIMELAPSE_TAKE_FRAME DEBUG=1
// 它会通过 MQTT 调 camera.take_a_photo，让摄像头服务**当场拍一张**，写到
//   /userdata/gcodes/pictures/pic_<YYYYMMDD_HHMMSS>.jpg
// 这张文件能用 Moonraker 的 /server/files/gcodes/pictures/... 读到，读完再删掉。
//
// 实测（2026-11-19，U1 192.168.1.100）：
//   POST /printer/gcode/script {"script":"TIMELAPSE_TAKE_FRAME DEBUG=1"} → ok
//   约 500ms 后 pic_20261119_145747.jpg 出现，89 KB 的当帧 JPEG；DELETE 可清除。
// 这条路径不启动延时摄影、不改打印机设置，也不会暂停当前打印。
// ---------------------------------------------------------------------------

const LIVE = new Map();        // host:port -> { buf, at }，节流用
const LIVE_MIN_MS = 15000;     // 15 秒最多拍一张，避免长期占用打印机 eMMC
const LIVE_WAIT_MS = 1100;     // 摄像头服务通常在 500ms 内回包，留足余量

function stamp(d, utc) {
  const p = (n) => String(n).padStart(2, '0');
  const y = utc ? d.getUTCFullYear() : d.getFullYear();
  const mo = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  const day = utc ? d.getUTCDate() : d.getDate();
  const h = utc ? d.getUTCHours() : d.getHours();
  const mi = utc ? d.getUTCMinutes() : d.getMinutes();
  const s = utc ? d.getUTCSeconds() : d.getSeconds();
  return String(y) + p(mo) + p(day) + '_' + p(h) + p(mi) + p(s);
}

/**
 * 主动抓一张 U1 的实时画面。失败时返回 ok:false，调用方再退回静态快照。
 * 节流期间返回上一张并带上真实年龄，界面不会突然跳回那张旧黑图。
 */
async function snapmakerLiveFrame(o = {}) {
  const host = String(o.host || '');
  const port = Number(o.port) || 7125;
  if (!host) return { ok: false, error: '缺少打印机地址' };

  // U1 的 Moonraker 里有 15fps 的 webcam（nginx 80 端口代理），优先用它；
  // 这样预览是连续快照，不再被 G-code 主动抓拍的 15 秒节流卡住。
  const webcam = await snapmakerWebcamFrame({ host, port });
  if (webcam.ok) return webcam;

  const key = host + ':' + port;
  const now = Date.now();
  const prev = LIVE.get(key);

  if (prev && now - prev.at < LIVE_MIN_MS) {
    return {
      ok: true, frames: [prev.buf], source: 'u1-live',
      staleSec: Math.max(0, Math.round((now - prev.at) / 1000)), cached: true,
    };
  }

  try {
    const Moonraker = require('./moonraker');
    const base = '/server/files/gcodes/';
    await Moonraker.request(host, port, 'POST', '/printer/gcode/script',
      { script: 'TIMELAPSE_TAKE_FRAME DEBUG=1' }, 8000);
    await new Promise((r) => setTimeout(r, LIVE_WAIT_MS));

    // 文件名用打印机本地时间生成；实测这台机器的 TZ 是 UTC。
    // 为兼容时钟偏差 / 其它时区，UTC 与本机时区各试前后几秒。
    const at = new Date();
    const names = [];
    for (let delta = -2; delta <= 3; delta++) {
      const t = new Date(at.getTime() + delta * 1000);
      names.push('pictures/pic_' + stamp(t, true) + '.jpg');
      names.push('pictures/pic_' + stamp(t, false) + '.jpg');
    }

    for (const name of names) {
      let buf = null;
      try {
        const r = await Moonraker.request(host, port, 'GET', base + name, null, 5000, { binary: true });
        buf = firstJpeg(r.buffer);
      } catch (_) { /* 这个秒没有文件，继续试下一个 */ }
      if (!buf) continue;
      // 抓完就删，别在打印机上攒调试照片；等删除完成再返回，便于测试与确认
      await Moonraker.request(host, port, 'DELETE', base + name, null, 5000).catch(() => {});
      LIVE.set(key, { buf, at: Date.now() });
      if (LIVE.size > 8) LIVE.delete(LIVE.keys().next().value);
      return { ok: true, frames: [buf], source: 'u1-live', staleSec: 0, path: name };
    }
    return { ok: false, error: '打印机摄像头没有返回新照片' };
  } catch (e) {
    return { ok: false, error: '主动抓拍失败：' + ((e && e.message) || String(e)) };
  }
}

module.exports = {
  httpFrame, snapmakerFrame, firstJpeg, resolveUrl,
  snapmakerLiveFrame, isNonImageStreamUrl, isDirectMjpegUrl,
  webcamSnapshotCandidates, pickSnapshotWebcam,
};
