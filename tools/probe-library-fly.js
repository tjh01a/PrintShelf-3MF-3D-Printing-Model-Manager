// 44 · 侧栏「模型库」四个入口飞入走查：全部模型 / 收藏 / 最近打开 / 切片模型。
// 每个入口点一次，确认都有动画在播、播完不留 transform、容器锁被还原。
// 用法：node launch.js --capture=<png> --ui-script=tools/probe-library-fly.js --no-seed
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// 只数「卡片上的动画」，避免把侧栏高亮之类的无关过渡算进来
const cardAnims = () => (document.getAnimations ? document.getAnimations() : [])
  .filter((a) => { const t = a.effect && a.effect.target; return !!(t && t.closest && t.closest('.card')); });
const log = (...a) => console.log('[libfly]', ...a);
const content = () => document.querySelector('#content');
const nav = (k) => document.querySelector('[data-smart="' + k + '"]');

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
await wait(800);

const out = { ok: false, steps: [] };

async function step(key) {
  const el = nav(key);
  if (!el) return { key, err: 'nav-not-found' };
  el.click();
  let seen = 0;
  for (let i = 0; i < 100; i++) {
    const n = cardAnims().length;
    if (n > 0) { seen = n; break; }
    await wait(40);
  }
  const c = content();
  const s = {
    key,
    anims: seen,
    flying: c ? (c.dataset.flying || '0') : '-',
    cards: document.querySelectorAll('#content .card').length,
    cls: c ? c.className : '-',
  };
  await wait(1600);
  const c2 = content();
  s.flyingAfter = c2 ? (c2.dataset.flying || '0') : '-';
  s.overflowAfter = c2 ? getComputedStyle(c2).overflow : '-';
  s.padAfter = c2 ? c2.style.paddingRight : '';
  s.transforms = Array.from(document.querySelectorAll('#content .card')).slice(0, 6)
    .map((x) => getComputedStyle(x).transform);
  log(key, '| anims', s.anims, '| flying', s.flying, '->', s.flyingAfter,
    '| cards', s.cards, '| cls', s.cls);
  return s;
}

for (const key of ['favorites', 'recentOpened', 'sliced', 'all']) {
  out.steps.push(await step(key));
}

const withCards = out.steps.filter((s) => !s.err && s.cards > 0);
out.ok = withCards.length > 0 &&
  withCards.every((s) => s.anims > 0 && s.flyingAfter === '0' && s.transforms.every((t) => t === 'none'));
log('steps', JSON.stringify(out.steps.map((s) => ({ k: s.key, a: s.anims, c: s.cards, err: s.err }))));
log('ok', out.ok);
return out;
