/**
 * 收尾脚本：把截图脚本临时加入的拓竹设备删掉，恢复用户原有配置（2026-11-29）。
 * 用法（必须带 --capture，否则 Electron 不会自己退出）：
 *   node launch.js --ui-script=tools/probe-hub-bambu-clean.js --capture=data/hub-clean.png --no-seed
 */
const out = { ok: false, removed: [] };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  // 等界面初始化完再用 contextBridge，直接调会拿到 undefined
  for (let i = 0; i < 40 && !(window.shelf && window.shelf.printersList); i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  await wait(800);
  const list = (await window.shelf.printersList()) || [];
  for (const p of list.filter((x) => x.kind === 'bambu')) {
    await window.shelf.printerRemove(p.id);
    out.removed.push(p.name || p.ip);
  }
  const after = (await window.shelf.printersList()) || [];
  out.remaining = after.map((p) => p.name || p.ip);
  out.ok = after.length === list.length - out.removed.length;
} catch (e) {
  out.error = (e && e.message) || String(e);
  await wait(10);
}
return out;
