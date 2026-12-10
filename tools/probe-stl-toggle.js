// 47 · STL 默认不进全部模型 + 统计栏「STL 模型」一键切换探针
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[probe-stl-toggle]', ...a);

for (let i = 0; i < 80; i++) {
  if (document.querySelector('#content .card') && document.querySelector('[data-stat-filter="stl"]')) break;
  await wait(150);
}

const stlBtn = () => document.querySelector('[data-stat-filter="stl"]');
const cards = () => Array.from(document.querySelectorAll('#content .card'));
const stlCards = () => cards().filter((c) => !!c.querySelector('.badge-stl'));
const titleText = () => (document.querySelector('#view-title') || {}).textContent || '';

// 1) 默认「全部模型」：只显示 3MF，不包含 STL；统计栏显示 STL 数量
const initTotal = cards().length;
const initStl = stlCards().length;
const btn1 = stlBtn();
const btnText = btn1 ? btn1.textContent.replace(/\s+/g, ' ').trim() : '';

// 2) 点击「STL 模型」：只显示 STL
if (btn1) btn1.click();
await wait(600);
const onlyStlTotal = cards().length;
const onlyStlCount = stlCards().length;
const activePressed = stlBtn() ? stlBtn().getAttribute('aria-pressed') : '';
const titleInStl = titleText();

// 截图留给这一步，或者再点一次验证恢复：先记录好状态再点一次验证恢复，最后再切回 STL 状态截图？
// 这里验证两次切换都成功后再切到 STL 截图或留全部模型截图都可以；我们切回全部模型后再确认一次。
if (stlBtn()) stlBtn().click();
await wait(600);
const restoredTotal = cards().length;
const restoredStl = stlCards().length;
const restoredPressed = stlBtn() ? stlBtn().getAttribute('aria-pressed') : '';
const restoredTitle = titleText();

const ok = initTotal > 0 &&
  initStl === 0 &&
  onlyStlTotal > 0 &&
  onlyStlTotal === onlyStlCount &&
  activePressed === 'true' &&
  titleInStl === 'STL 模型' &&
  restoredTotal === initTotal &&
  restoredStl === 0 &&
  restoredPressed === 'false' &&
  restoredTitle === '全部模型';

log(JSON.stringify({
  initTotal, initStl, btnText,
  onlyStlTotal, onlyStlCount, activePressed, titleInStl,
  restoredTotal, restoredStl, restoredPressed, restoredTitle, ok,
}));
return {
  ok, initTotal, initStl, btnText,
  onlyStlTotal, onlyStlCount, activePressed, titleInStl,
  restoredTotal, restoredStl, restoredPressed, restoredTitle,
};
