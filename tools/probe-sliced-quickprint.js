// 47 · 切片模型卡片悬停一键发送打印机 真实 DOM 走查探针
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[probe-quickprint]', ...a);

for (let i = 0; i < 80; i++) {
  if (document.querySelector('[data-smart="sliced"]')) break;
  await wait(150);
}
const nav = document.querySelector('[data-smart="sliced"]');
if (!nav) return { ok: false, reason: 'no-sliced-nav' };
nav.click();

for (let i = 0; i < 60; i++) {
  if (document.querySelector('#content .sliced-card')) break;
  await wait(150);
}
await wait(500);

const cards = document.querySelectorAll('#content .sliced-card');
const sendBtn = document.querySelector('#content .sliced-card [data-sliced-act="send-print"]');
if (!sendBtn) return { ok: false, reason: 'no-send-btn', cards: cards.length };

// 模拟鼠标悬停到「发送到打印机」主按钮
sendBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
await wait(600);

const pop = document.querySelector('.qprint-pop.qpop-in');
const items = pop ? Array.from(pop.querySelectorAll('.qprint-item')).map((el) => ({
  id: el.dataset.printerId,
  text: el.textContent.replace(/\s+/g, ' ').trim(),
})) : [];
const dir = pop ? pop.dataset.dir : '';

// 过滤后只保留兼容的打印机（快造切片只显示快造，不显示拓竹）
const ok = cards.length >= 2 && !!pop && items.length === 1 &&
  items[0].text.includes('发送到') &&
  !items.some((x) => x.text.includes('机型差异')) &&
  (dir === 'down' || dir === 'up');

log('cards=', cards.length, 'pop=', !!pop, 'dir=', dir, 'items=', JSON.stringify(items), 'ok=', ok);
return { ok, cards: cards.length, pop: !!pop, dir, items };
