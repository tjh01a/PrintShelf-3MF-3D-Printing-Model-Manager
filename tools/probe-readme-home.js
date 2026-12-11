// README 配图走查：主库首屏（拼贴开、缩略图占满），等图片全部解码完再截图
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(200);
}
const later = document.querySelector('[data-ob="later"]');
if (later) {
  later.click();
  await wait(500);
}

const content = document.querySelector('#content');
if (content) content.scrollTop = 0;

for (let i = 0; i < 80; i++) {
  const imgs = Array.from(document.querySelectorAll('#content img'));
  const visible = imgs.filter((im) => im.complete && im.naturalWidth > 0);
  if (visible.length >= 20) break;
  await wait(200);
}
// 等飞入动画彻底结束，别截到中间态
for (let i = 0; i < 100; i++) {
  const flying = content ? content.dataset.flying : '';
  const anims = document.getAnimations ? document.getAnimations().filter((a) => a.playState === 'running') : [];
  if (flying !== '1' && anims.length === 0) break;
  await wait(200);
}
if (content) content.scrollTop = 0;
await wait(1200);

const cards = document.querySelectorAll('#content .card').length;
const imgs = Array.from(document.querySelectorAll('#content img'));
const loaded = imgs.filter((im) => im.complete && im.naturalWidth > 0).length;
console.log('[readme-home]', JSON.stringify({ cards, imgs: imgs.length, loaded }));
return { ok: cards > 0 && loaded > 0, cards, imgs: imgs.length, loaded };
