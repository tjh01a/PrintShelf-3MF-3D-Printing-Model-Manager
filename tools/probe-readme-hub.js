// README 配图走查：设备中心（机群卡片 + 控制面板）
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 90; i++) {
  if (typeof window.__printshelfOpenDevices === 'function') break;
  await wait(200);
}
const later = document.querySelector('[data-ob="later"]');
if (later) {
  later.click();
  await wait(500);
}

window.__printshelfOpenDevices();
await wait(1200);
// 等首轮快照回来（温度、进度、摄像头）
await wait(6000);

const first = document.querySelector('#device-hub .dh-card');
if (first) {
  first.click();
  await wait(2500);
}

const diag = typeof window.__printshelfDeviceHub === 'function' ? window.__printshelfDeviceHub() : null;
const info = {
  cards: document.querySelectorAll('#device-hub .dh-card').length,
  online: document.querySelectorAll('#device-hub .dh-dot.online, #device-hub .dh-dot.printing').length,
  title: (document.querySelector('#device-hub .dh-stage-title h2') || {}).innerText || '',
  buttons: [...document.querySelectorAll('#device-hub .dh-btn')].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 12),
};
console.log('[hub-shot]', JSON.stringify(info));
return { ok: info.cards > 0, ...info, diag };
