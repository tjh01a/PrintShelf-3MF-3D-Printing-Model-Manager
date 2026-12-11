// README 配图走查：3D 打印农场工作台
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 90; i++) {
  if (document.querySelector('#brand-mode-toggle')) break;
  await wait(200);
}
const later = document.querySelector('[data-ob="later"]');
if (later) {
  later.click();
  await wait(500);
}

// 灌几台示例机，让机群墙有内容（只写隔离数据目录）
let added = 0;
try {
  const existing = await window.shelf.printersList();
  if (!existing || !existing.length) {
    const items = [
      { kind: 'bambu', adapter: 'bambu', name: '拓竹 P1S · A 机', ip: '127.0.0.11', port: 8883, serial: '01S00C000000011', accessCode: '12345678', model: 'P1S', mode: 'lan' },
      { kind: 'snapmaker', adapter: 'moonraker', name: '快造 U1 · B 机', ip: '127.0.0.12', port: 17125, model: 'Snapmaker U1' },
      { kind: 'creality', adapter: 'moonraker', name: '创想 K1 Max', ip: '127.0.0.13', port: 14408, model: 'Creality K1 Max' },
      { kind: 'anycubic', adapter: 'octoprint', name: '纵维 Kobra 2', ip: '127.0.0.14', port: 18071, model: 'Kobra 2' },
    ];
    for (const it of items) {
      try { await window.shelf.printerAdd(it); added++; } catch (e) { console.log('[farm-shot] add fail', it.name, e.message); }
    }
  }
} catch (e) {
  console.log('[farm-shot] printers error', e.message);
}
await wait(4500);

const btn = document.querySelector('#brand-mode-toggle');
if (btn) btn.click();
await wait(1800);

// 让批次切片工坊的模型列表也加载出来
const sliceTab = document.querySelector('[data-farm-tab="slice"]');
if (sliceTab) sliceTab.click();
await wait(1200);

const ws = document.querySelector('#farm-workspace');
console.log('[farm-shot]', JSON.stringify({
  added,
  mode: document.documentElement.dataset.appMode,
  hidden: ws ? ws.hidden : 'no-ws',
  nodes: document.querySelectorAll('#farm-workspace .farm-node').length,
  cards: document.querySelectorAll('#farm-workspace .farm-model-card').length,
}));
return {
  ok: !!ws && ws.hidden === false,
  added,
  mode: document.documentElement.dataset.appMode,
  nodes: document.querySelectorAll('#farm-workspace .farm-node').length,
};
