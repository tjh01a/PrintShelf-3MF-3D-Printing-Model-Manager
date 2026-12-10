// 47 · 连续滚动飞入 + 拼贴列数自适配 + STL 卡片 + Motion 2.0 真实 DOM 走查探针
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[probe-47]', ...a);

for (let i = 0; i < 80; i++) {
  if (document.querySelector('#content .card')) break;
  await wait(150);
}
const c = document.querySelector('#content');
const cards = document.querySelectorAll('#content .card');
const stlBadge = document.querySelector('#content .badge-stl');
const mosaicCols = document.documentElement.dataset.mosaicCols || '';

const mApi = window.__printshelfMotionApi;
const beforeScroll = mApi ? (mApi.motionDiag().flyScroll || 0) : -1;

// 分 4 段向下滚动，验证每一段都有新卡片持续飞入（修复用户反馈的「下拉不会一直飞入」）
const scrollSteps = [];
for (const target of [480, 960, 1480, 2000]) {
  c.scrollTop = target;
  await wait(260);
  const d = mApi ? mApi.motionDiag() : {};
  scrollSteps.push({
    top: Math.round(c.scrollTop),
    flyScroll: d.flyScroll || 0,
    flyScrollCards: d.flyScrollCards || 0,
  });
}

// 切回顶部再切到收藏（测侧栏滑条 glideNavIndicator）再回全部模型（测进入飞入 + STL 展示）
const favNav = document.querySelector('[data-smart="favorites"]');
if (favNav) { favNav.click(); await wait(500); }
const allNav = document.querySelector('[data-smart="all"]');
if (allNav) { allNav.click(); await wait(900); }

// 测收藏按钮微弹簧
const favBtn = document.querySelector('#content .card .card-fav');
if (favBtn) { favBtn.click(); await wait(250); }

// 测 off 档 0 animate() 契约
let offSafe = false;
if (mApi) {
  offSafe = mApi.withLevel('off', () => {
    const a1 = mApi.microSpring(favBtn, 'star');
    const a2 = mApi.observeScrollFly(Array.from(document.querySelectorAll('#content .card')), c);
    return a1 === null && a2.observed === 0 && a2.immediate === 0;
  });
}

// 回到顶部，确保截图展示 STL 缩略图与拼贴卡片
c.scrollTop = 0;
await wait(400);

const diag = mApi ? mApi.motionDiag() : {};
const lastStep = scrollSteps[scrollSteps.length - 1] || { flyScroll: 0, flyScrollCards: 0 };
const ok = cards.length >= 20 &&
  !!stlBadge &&
  lastStep.flyScroll >= 2 &&
  lastStep.flyScrollCards >= 4 &&
  (diag.glide || 0) >= 1 &&
  (diag.spring || 0) >= 1 &&
  offSafe;

log('cards=', cards.length, 'stlBadge=', !!stlBadge, 'mosaicCols=', mosaicCols,
  'scrollSteps=', JSON.stringify(scrollSteps), 'diag=', JSON.stringify(diag), 'offSafe=', offSafe, 'ok=', ok);
return { ok, cards: cards.length, stlBadge: !!stlBadge, mosaicCols, scrollSteps, diag, offSafe };
