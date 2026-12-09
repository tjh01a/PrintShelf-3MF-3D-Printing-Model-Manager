// 44 · 切片模型飞入走查（截图版）：点侧栏「切片模型」，把飞入动画冻结在 ~40% 处截图。
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[sliced-shot]', ...a);

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
await wait(600);
const sliced = document.querySelector('[data-smart="sliced"]');
if (!sliced) return { ok: false, reason: 'nav-not-found' };
sliced.click();

let anims = [];
for (let i = 0; i < 100; i++) {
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
const c = document.querySelector('#content');
log('cards', document.querySelectorAll('#content .card').length, '| anims', anims.length,
  '| frozen', frozen, '| cls', c ? c.className : '-');
return { ok: frozen > 0, frozen, cls: c ? c.className : '-' };
