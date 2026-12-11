// README 配图走查：设置 → 外观（外观页的拼贴/飞入/动效开关）
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#btn-settings')) break;
  await wait(200);
}
const later = document.querySelector('[data-ob="later"]');
if (later) {
  later.click();
  await wait(400);
}

document.querySelector('#btn-settings').click();
for (let i = 0; i < 40; i++) {
  if (document.querySelector('#settings [data-tab="appearance"], .settings [data-tab="appearance"], [data-tab="appearance"]')) break;
  await wait(200);
}
const tab = document.querySelector('[data-tab="appearance"]');
if (tab) tab.click();
await wait(900);

const mosaicRow = Array.from(document.querySelectorAll('label, .set-row, .form-row')).find((n) => /按文件大小自动排布卡片/.test(n.textContent || ''));
if (mosaicRow) mosaicRow.scrollIntoView({ block: 'center' });
await wait(800);

const found = {
  tab: !!tab,
  mosaic: !!document.querySelector('[data-bind="ui.sizeMosaic"]'),
  fly: !!document.querySelector('[data-bind="ui.sizeMosaicFly"]'),
};
console.log('[settings-shot]', JSON.stringify(found));
return { ok: found.tab && found.mosaic, ...found };
