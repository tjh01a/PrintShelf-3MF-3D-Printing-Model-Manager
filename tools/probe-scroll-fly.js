// 44 · 滚动追加飞入走查：往下滑触发的每一批新卡片都要飞入，
// 且不能锁滚动容器、不能被用户自己的滚动打断。
// 用法：node launch.js --capture=<png> --ui-script=tools/probe-scroll-fly.js --no-seed
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// 只数「卡片上的动画」，避免把侧栏高亮之类的无关过渡算进来
const cardAnims = () => (document.getAnimations ? document.getAnimations() : [])
  .filter((a) => { const t = a.effect && a.effect.target; return !!(t && t.closest && t.closest('.card')); });
const log = (...a) => console.log('[scrollfly]', ...a);
const content = () => document.querySelector('#content');

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
await wait(1200);

const out = { ok: false, rounds: [] };
const diag = () => window.__printshelfRender || {};
out.cardsStart = document.querySelectorAll('#content .card').length;
out.appendStart = diag().appended || 0;

for (let round = 0; round < 4; round++) {
  const c = content();
  if (!c) break;
  const before = { cards: document.querySelectorAll('#content .card').length, appended: diag().appended || 0 };
  // 滚到底部触发 appendMore
  c.scrollTop = c.scrollHeight;
  c.dispatchEvent(new Event('scroll', { bubbles: true }));
  let seen = 0;
  for (let i = 0; i < 60; i++) {
    const n = cardAnims().length;
    if (n > 0) { seen = n; break; }
    await wait(40);
  }
  const mid = {
    anims: seen,
    flying: c.dataset.flying || '0',
    overflow: getComputedStyle(c).overflow,
    flyAppend: diag().flyAppend || 0,
    flyAppendCards: diag().flyAppendCards || 0,
  };
  // 动画期间再滚一次：追加批次不应该被滚动打断
  c.scrollTop = c.scrollHeight;
  c.dispatchEvent(new Event('scroll', { bubbles: true }));
  await wait(120);
  const stillRunning = cardAnims().length;
  await wait(1500);
  const after = {
    cards: document.querySelectorAll('#content .card').length,
    appended: diag().appended || 0,
    animsLeft: cardAnims().length,
    flying: c.dataset.flying || '0',
  };
  out.rounds.push({ round, before, mid, stillRunning, after });
  log('round', round, '| anims', seen, '| flying', mid.flying, '| overflow', mid.overflow,
    '| flyAppend', mid.flyAppend, '(', mid.flyAppendCards, ')',
    '| 滚动后仍在播', stillRunning,
    '| cards', before.cards, '->', after.cards, '| animsLeft', after.animsLeft);
}

const grew = out.rounds.filter((r) => r.after.cards > r.before.cards);
out.ok = grew.length > 0 &&
  grew.every((r) => r.mid.anims > 0 && r.mid.flying === '0' && r.mid.overflow !== 'hidden' && r.after.animsLeft === 0);
log('ok', out.ok);
return out;
