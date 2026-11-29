/**
 * 走查探针（三）：设备中心的「拓竹账号」按钮能打开云端通道弹窗，且不写数据。
 */
const out = { ok: false, checks: [] };
const ok = (name, cond, extra) => { out.checks.push({ name, pass: !!cond, extra }); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  for (let i = 0; i < 24 && typeof window.__printshelfOpenDevices !== 'function'; i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  window.__printshelfOpenDevices();
  await wait(1000);

  window.__printshelfDeviceHubInject({
    scan: [{ kind: 'bambu', host: '192.168.0.177', port: 8883, name: '拓竹 A1 mini', sources: ['port'], confidence: 'high', needs: ['accessCode'] }],
  });
  await wait(300);

  const btn = document.querySelector('#device-hub [data-act="bambu-account"]');
  ok('拓竹账号入口存在', !!btn);
  if (btn) {
    btn.click();
    let modal = null;
    for (let i = 0; i < 20 && !modal; i++) {
      await wait(250);
      modal = document.getElementById('bambu-account-backdrop');
    }
    ok('点击后打开拓竹账号弹窗', !!modal);
    out.title = modal ? (modal.querySelector('.ow-title') || {}).textContent : '';
    ok('弹窗标题正确', /拓竹账号/.test(out.title || ''), out.title);
    if (modal) {
      modal.querySelector('[data-ba="close"]')?.click();
      await wait(300);
      ok('可以关闭', !document.getElementById('bambu-account-backdrop'));
    }
  }
  out.ok = out.checks.every((c) => c.pass);
} catch (e) {
  out.error = (e && e.stack) || String(e);
  out.ok = false;
}
return out;
