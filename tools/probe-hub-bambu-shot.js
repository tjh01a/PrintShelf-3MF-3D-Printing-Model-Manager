/**
 * 截图脚本：拓竹免登录一键连之后，设备卡上真的出状态（2026-11-29）。
 * 只添加、不删除，截图完用 probe-hub-bambu-clean.js 收尾，避免污染用户配置。
 */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { ok: false };
try {
  for (let i = 0; i < 24 && typeof window.__printshelfOpenDevices !== 'function'; i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  window.__printshelfOpenDevices();
  await wait(1200);

  const scanBtn = document.querySelector('#device-hub [data-act="scan"]');
  scanBtn.click();
  let row = null;
  for (let i = 0; i < 60 && !row; i++) {
    await wait(500);
    row = Array.from(document.querySelectorAll('#device-hub .dh-discover-row'))
      .find((n) => /拓竹/.test(n.textContent || '') && n.querySelector('[data-act="add-result"]')) || null;
  }
  if (!row) throw new Error('没扫到可连接的拓竹');
  row.querySelector('[data-act="add-result"]').click();

  let snap = null;
  for (let i = 0; i < 30; i++) {
    await wait(1000);
    const snaps = (await window.shelf.printersSnapshot()) || [];
    snap = snaps.find((s) => s.kind === 'bambu') || null;
    if (snap && snap.online) break;
  }
  if (!snap || !snap.online) throw new Error('拓竹没上线：' + JSON.stringify(snap));
  // 收起发现面板，让拓竹设备卡占据主视野
  const closeScan = document.querySelector('#device-hub [data-act="close-scan"]');
  if (closeScan) closeScan.click();
  await wait(2500);
  out.ok = true;
  out.snap = { online: snap.online, state: snap.stateText, job: snap.jobName || snap.fileName };
} catch (e) {
  out.error = (e && e.message) || String(e);
}
return out;
