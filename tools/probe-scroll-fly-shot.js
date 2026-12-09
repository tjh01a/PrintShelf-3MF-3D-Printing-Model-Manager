// 44 · 滚动追加飞入走查（截图版）：往下滑触发一批追加，把这批动画冻结在 ~40% 处，
// 让 --capture 截到「卡片源源不断飞进来」的中间态。用完即弃，不改产品代码。
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[scroll-shot]', ...a);

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
await wait(1200);

const c = document.querySelector('#content');
const before = document.querySelectorAll('#content .card').length;
c.scrollTop = c.scrollHeight;
c.dispatchEvent(new Event('scroll', { bubbles: true }));

let anims = [];
for (let i = 0; i < 80; i++) {
  anims = document.getAnimations ? document.getAnimations() : [];
  if (anims.length > 0) break;
  await wait(30);
}
let frozen = 0;
for (const a of anims) {
  try {
    const t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
    const dur = t ? Number(t.duration) || 0 : 0;
    const delay = t ? Number(t.delay) || 0 : 0;
    a.pause();
    a.currentTime = delay + dur * 0.4;
    frozen++;
  } catch (_) { /* 忽略已结束的动画 */ }
}
await wait(300);
const after = document.querySelectorAll('#content .card').length;
const sample = Array.from(document.querySelectorAll('#content .card')).slice(-6).map((el) => ({
  tf: getComputedStyle(el).transform,
  op: getComputedStyle(el).opacity,
}));
log('cards', before, '->', after, '| anims', anims.length, '| frozen', frozen,
  '| flying', c.dataset.flying || '0', '| sample', JSON.stringify(sample));
return { ok: frozen > 0, before, after, frozen, flying: c.dataset.flying || '0' };
