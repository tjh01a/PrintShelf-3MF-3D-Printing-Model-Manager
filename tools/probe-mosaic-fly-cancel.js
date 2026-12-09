// 42 · 飞入走查（取消路径）：动画播到一半用户滚动，必须立刻收掉且不留残留。
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[fly-cancel]', ...a);

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
const sliced = document.querySelector('[data-smart="sliced"]');
if (!sliced) return { ok: false, reason: 'no-sliced-nav' };
sliced.click();
await wait(1500);
const all = document.querySelector('[data-smart="all"]');
if (!all) return { ok: false, reason: 'no-all-nav' };
all.click();

let seen = 0;
for (let i = 0; i < 80; i++) {
  const n = document.getAnimations ? document.getAnimations().length : 0;
  if (n > 0) { seen = n; break; }
  await wait(30);
}
const c = document.querySelector('#content');
const during = {
  anims: seen,
  flying: c ? (c.dataset.flying || '0') : '-',
  vis: c ? c.style.visibility : '',
};
// 用户滚一下：应当立刻收掉
window.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }));
await wait(250);
const cards = Array.from(document.querySelectorAll('#content .card')).slice(0, 10);
const after = {
  anims: document.getAnimations ? document.getAnimations().length : -1,
  flying: c ? (c.dataset.flying || '0') : '-',
  vis: c ? c.style.visibility : '',
  padRight: c ? c.style.paddingRight : '',
  overflow: c ? getComputedStyle(c).overflow : '-',
  transforms: cards.map((el) => getComputedStyle(el).transform),
  opacity: cards.map((el) => getComputedStyle(el).opacity),
};
const ok = during.anims > 0 &&
  after.flying === '0' &&
  after.vis === '' &&
  after.padRight === '' &&
  after.overflow !== 'hidden' &&
  after.transforms.every((t) => t === 'none') &&
  after.opacity.every((o) => o === '1');
log('during', JSON.stringify(during), '| after', JSON.stringify(after), '| ok', ok);
return { ok, during, after };
