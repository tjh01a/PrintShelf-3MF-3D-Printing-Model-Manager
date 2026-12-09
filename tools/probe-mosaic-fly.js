// 42 · 拼贴飞入走查：从「切片模型」切回「全部模型」，确认飞入触发、播完后不留残留。
// 用法：node launch.js --capture=<png> --ui-script=tools/probe-mosaic-fly.js --no-seed
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[fly]', ...a);
const content = () => document.querySelector('#content');

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
const out = { ok: false };
const sliced = document.querySelector('[data-smart="sliced"]');
log('nav-found', !!sliced);
if (!sliced) return { ok: false, reason: 'nav-not-found' };

sliced.click();
await wait(1500);
out.cardsInSliced = document.querySelectorAll('#content .card').length;
log('sliced-cards', out.cardsInSliced);

// 点侧栏会整块重渲染导航，刚才拿到的节点已经脱离文档，必须重新查
const all = document.querySelector('[data-smart="all"]');
if (!all) return { ok: false, reason: 'nav-all-not-found' };
all.click();
// 等动画出现（刷新是异步的：16ms 合并 + 一次查询）
let seen = 0;
for (let i = 0; i < 80; i++) {
  const n = document.getAnimations ? document.getAnimations().length : 0;
  if (n > 0) { seen = n; break; }
  await wait(50);
}
const c = content();
out.anims = seen;
out.flying = c ? (c.dataset.flying || '0') : '-';
out.lastFly = (window.__printshelfRender || {}).lastFly || null;
out.paddingRightDuring = c ? c.style.paddingRight : '';
out.overflowDuring = c ? getComputedStyle(c).overflow : '-';
log('anims', seen, '| flying', out.flying, '| lastFly', JSON.stringify(out.lastFly),
  '| overflow', out.overflowDuring, '| padRight', out.paddingRightDuring);

await wait(1800);
const cards = Array.from(document.querySelectorAll('#content .card')).slice(0, 10);
out.transformsAfter = cards.map((x) => getComputedStyle(x).transform);
out.flyingAfter = c ? (c.dataset.flying || '0') : '-';
out.paddingRightAfter = c ? c.style.paddingRight : '';
out.overflowAfter = c ? getComputedStyle(c).overflow : '-';
out.scrollTop = c ? c.scrollTop : -1;
out.cards = document.querySelectorAll('#content .card').length;
out.tiers = (() => {
  const d = {};
  for (const el of document.querySelectorAll('#content .card')) {
    const t = el.dataset.tier || '(none)';
    d[t] = (d[t] || 0) + 1;
  }
  return d;
})();
out.ok = seen > 0 &&
  out.transformsAfter.every((t) => t === 'none') &&
  out.flyingAfter === '0' &&
  out.paddingRightAfter === '' &&
  out.overflowAfter !== 'hidden';
log('after', JSON.stringify(out));
return out;
