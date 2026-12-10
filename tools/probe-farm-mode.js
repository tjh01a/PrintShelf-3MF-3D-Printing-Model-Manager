// 48 · 3D 打印农场模式一键切换探针（左上角品牌图标）
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 60; i++) {
  if (document.querySelector('#brand-mode-toggle') && document.querySelector('#farm-workspace')) break;
  await wait(120);
}

const btn = document.querySelector('#brand-mode-toggle');
const sub = document.querySelector('#brand-subtitle');
const ws = document.querySelector('#farm-workspace');
const root = document.documentElement;

const initMode = root.dataset.appMode || '';
const initSub = sub ? sub.textContent.trim() : '';
const initHidden = ws ? ws.hidden : true;

// 点击左上角切入「3D打印农场」模式
if (btn) btn.click();
await wait(700);

const farmMode = root.dataset.appMode || '';
const farmSub = sub ? sub.textContent.trim() : '';
const farmHidden = ws ? ws.hidden : true;
const hasFleetPane = !!document.querySelector('#farm-workspace .farm-topbar');
const tabCount = document.querySelectorAll('#farm-workspace .farm-tab').length;

// 留在农场模式截图，但顺便验证 tab 切换也工作
const presetTab = document.querySelector('[data-farm-tab="presets"]');
if (presetTab) presetTab.click();
await wait(200);
const sliceTab = document.querySelector('[data-farm-tab="slice"]');
if (sliceTab) sliceTab.click();
await wait(250);

const ok = initMode === 'library' &&
  initHidden === true &&
  farmMode === 'farm' &&
  farmSub === '3D打印农场 (Beta)' &&
  farmHidden === false &&
  hasFleetPane &&
  tabCount === 3;

return { ok, initMode, initSub, initHidden, farmMode, farmSub, farmHidden, hasFleetPane, tabCount };
