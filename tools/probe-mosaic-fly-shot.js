// 42 · 拼贴飞入走查（截图版）：切回「全部模型」后把飞入动画冻结在 ~40% 处，
// 让 --capture 截到「卡片从四面八方飞进来」的中间态。用完即弃，不改产品代码。
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[fly-shot]', ...a);

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
const sliced = document.querySelector('[data-smart="sliced"]');
if (!sliced) return { ok: false, reason: 'nav-not-found' };

sliced.click();
await wait(1500);
// 点侧栏会整块重渲染导航，必须重新查节点
const all = document.querySelector('[data-smart="all"]');
if (!all) return { ok: false, reason: 'nav-all-not-found' };
all.click();

let anims = [];
for (let i = 0; i < 80; i++) {
  anims = document.getAnimations ? document.getAnimations() : [];
  if (anims.length > 0) break;
  await wait(30);
}
log('anims', anims.length);
let frozen = 0;
for (const a of anims) {
  try {
    const t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
    const dur = t ? Number(t.duration) || 0 : 0;
    const delay = t ? Number(t.delay) || 0 : 0;
    a.pause();
    a.currentTime = delay + dur * 0.42;
    frozen++;
  } catch (_) { /* 忽略已结束的动画 */ }
}
await wait(300);
const c = document.querySelector('#content');
const sample = Array.from(document.querySelectorAll('#content .card')).slice(0, 6).map((el) => ({
  tf: getComputedStyle(el).transform,
  op: getComputedStyle(el).opacity,
  tier: el.dataset.tier || null,
}));
log('frozen', frozen, '| flying', c ? (c.dataset.flying || '0') : '-', '| sample', JSON.stringify(sample));
return { ok: frozen > 0, frozen, flying: c ? (c.dataset.flying || '0') : '-', sample };
