// 42 · 飞入走查（带滚动位置）：滚到中间 → 切走 → 切回，滚动位置必须原样保留，
// 并且飞入的是「当前可见的那批卡片」。
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[fly-scroll]', ...a);

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
const c = document.querySelector('#content');
c.scrollTop = 900;
await wait(500);
const before = c.scrollTop;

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
const during = {
  anims: seen,
  scrollTop: c.scrollTop,
  flying: c.dataset.flying || '0',
  lastFly: (window.__printshelfRender || {}).lastFly || null,
};
await wait(1800);
const cards = Array.from(document.querySelectorAll('#content .card'));
const firstVisible = cards.find((el) => {
  const r = el.getBoundingClientRect();
  const cr = c.getBoundingClientRect();
  return r.bottom > cr.top && r.top < cr.bottom;
});
const after = {
  scrollTop: c.scrollTop,
  flying: c.dataset.flying || '0',
  padRight: c.style.paddingRight,
  overflow: getComputedStyle(c).overflow,
  transformsNone: cards.slice(0, 10).every((el) => getComputedStyle(el).transform === 'none'),
  lastMode: (window.__printshelfRender || {}).lastMode || null,
  firstVisibleTier: firstVisible ? (firstVisible.dataset.tier || null) : null,
};
const ok = before > 0 && Math.abs(after.scrollTop - before) < 4 &&
  after.flying === '0' && after.padRight === '' && after.overflow !== 'hidden' && after.transformsNone;
log('before', before, '| during', JSON.stringify(during), '| after', JSON.stringify(after), '| ok', ok);
return { ok, before, during, after };


