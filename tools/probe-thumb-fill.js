// 44 · 缩略图占满图框走查：确认没有棋盘格、图片贴满媒体框、比例差太多的图自动退回 contain。
// 用法：node launch.js --capture=<png> --ui-script=tools/probe-thumb-fill.js --no-seed
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[thumbs]', ...a);

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
// 等懒加载缩略图把 src 填上并解码完
await wait(2500);

const out = { ok: false };
const imgs = Array.from(document.querySelectorAll('#content .card-img'));
out.imgs = imgs.length;

const firstMedia = document.querySelector('#content .card-media');
out.beforeContent = firstMedia ? getComputedStyle(firstMedia, '::before').content : '(no-media)';
out.defaultFit = imgs.length ? getComputedStyle(imgs[0]).objectFit : '-';
out.defaultPadding = imgs.length ? getComputedStyle(imgs[0]).padding : '-';

let fillOk = 0;
let cover = 0;
let contain = 0;
let fallback = 0;
let notLoaded = 0;
const bad = [];
for (const img of imgs) {
  const box = img.parentElement;
  if (!box) continue;
  if (img.dataset.fallback === '1') fallback++;
  if (!img.naturalWidth) { notLoaded++; continue; }
  const fit = img.dataset.fit || 'cover';
  if (fit === 'contain') contain++; else cover++;
  const ir = img.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  const cs = getComputedStyle(img);
  const same = Math.abs(ir.width - br.width) < 1.5 && Math.abs(ir.height - br.height) < 1.5;
  if (same && cs.padding === '0px') fillOk++;
  else if (bad.length < 6) {
    bad.push({ iw: Math.round(ir.width), bw: Math.round(br.width), ih: Math.round(ir.height), bh: Math.round(br.height), pad: cs.padding });
  }
}
out.fillOk = fillOk;
out.cover = cover;
out.contain = contain;
out.fallback = fallback;
out.notLoaded = notLoaded;
out.bad = bad;
log('imgs', out.imgs, '| before', out.beforeContent, '| fit', out.defaultFit, '| pad', out.defaultPadding);
log('fillOk', fillOk, '| cover', cover, '| contain', contain, '| fallback', fallback, '| notLoaded', notLoaded);
if (bad.length) log('BAD', JSON.stringify(bad));

out.ok = out.imgs > 0 &&
  out.beforeContent === 'none' &&
  out.defaultPadding === '0px' &&
  bad.length === 0 &&
  fillOk > 0;
log('ok', out.ok);
return out;
