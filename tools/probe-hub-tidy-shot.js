/** 截图用：设备中心一键整理确认清单（mock 数据，不写配置）。 */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 24 && typeof window.__printshelfOpenDevices !== 'function'; i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  window.__printshelfOpenDevices();
  await wait(1100);

  window.__printshelfDiscoverOverride = async () => ([
    { kind: 'bambu', host: '192.168.0.177', port: 8883, name: '拓竹 A1 mini', protocol: 'Bambu LAN · MQTT/FTPS', sources: ['port'], confidence: 'high', needs: ['accessCode'], beta: false },
    { kind: 'anycubic', host: '192.168.0.188', port: 18910, name: '纵维立方 Kobra', protocol: 'Anycubic LAN', sources: ['mdns'], confidence: 'high', needs: [], beta: true },
  ]);
  const first = (document.querySelector('#device-hub .dh-card') || {}).getAttribute
    ? document.querySelector('#device-hub .dh-card').getAttribute('data-id') : null;
  window.__printshelfDeviceHubInject({ snap: first ? [{ id: first, online: false, state: 'offline', stateText: '离线' }] : [] });
  await wait(300);

  document.querySelector('#device-hub [data-act="tidy"]')?.click();
  for (let i = 0; i < 30; i++) {
    await wait(300);
    if (Array.from(document.querySelectorAll('.modal')).some((m) => /一键整理设备/.test(m.textContent || ''))) break;
  }
  await wait(400);
  return { ok: true };
} catch (e) {
  return { ok: false, error: String((e && e.stack) || e) };
}
