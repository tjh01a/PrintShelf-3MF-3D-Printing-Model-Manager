/**
 * 走查探针（二）：注入 mock 设备验证设备中心三个入口的渲染与确认流程。
 *
 * 只改渲染层内存，不写 settings、不动真实打印机。
 */
const out = { ok: false, checks: [] };
const ok = (name, cond, extra) => { out.checks.push({ name, pass: !!cond, extra }); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  for (let i = 0; i < 24 && typeof window.__printshelfOpenDevices !== 'function'; i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  window.__printshelfOpenDevices();
  await wait(1200);

  const diag = window.__printshelfDeviceHub ? window.__printshelfDeviceHub() : {};
  const real = Array.from(document.querySelectorAll('#device-hub .dh-card')).map((n) => n.getAttribute('data-id'));
  const first = real[0];

  // 稳定注入扫描结果：不依赖真实网络（扫描入口支持测试覆盖）
  window.__printshelfDiscoverOverride = async () => ([
    { kind: 'bambu', host: '192.168.0.177', port: 8883, name: '拓竹 A1 mini', protocol: 'Bambu LAN · MQTT/FTPS', sources: ['port'], confidence: 'high', needs: ['accessCode'], beta: false },
    { kind: 'anycubic', host: '192.168.0.188', port: 18910, name: '纵维立方 Kobra', protocol: 'Anycubic LAN', sources: ['mdns'], confidence: 'high', needs: [], beta: true },
    { kind: 'moonraker', host: '192.168.0.199', port: 7125, name: 'Klipper 测试机', protocol: 'Klipper · Moonraker', sources: ['ssdp'], confidence: 'high', needs: [], beta: true },
  ]);

  // 注入：一台离线快照 + 一条拓竹扫描结果
  window.__printshelfDeviceHubInject({
    snap: first ? [{ id: first, online: false, state: 'offline', stateText: '离线' }] : [],
    scan: [
      { kind: 'bambu', host: '192.168.0.177', port: 8883, name: '拓竹 A1 mini', protocol: 'Bambu LAN · MQTT/FTPS', sources: ['port'], confidence: 'high', needs: ['accessCode'], beta: false },
      { kind: 'anycubic', host: '192.168.0.188', port: 18910, name: '纵维立方 Kobra', protocol: 'Anycubic LAN', sources: ['mdns'], confidence: 'high', needs: [], beta: true },
    ],
  });
  await wait(300);

  const btn = (act) => document.querySelector(`#device-hub [data-act="${act}"]`);
  ok('有扫描局域网', !!btn('scan'));
  ok('有一键整理', !!btn('tidy'));
  ok('有手动添加', !!btn('manual'));
  ok('有拓竹账号入口', !!btn('bambu-account'));
  ok('离线时出现移除离线入口', !!btn('prune'), btn('prune') ? btn('prune').innerText.trim() : '');

  const hints = Array.from(document.querySelectorAll('#device-hub .dh-disc-hint')).map((n) => n.textContent.trim());
  ok('拓竹行有访问码来源提示', hints.some((h) => /访问码/.test(h)), hints[0] || '');
  const bambooRow = Array.from(document.querySelectorAll('#device-hub .dh-discover-row')).find((n) => /拓竹/.test(n.textContent || ''));
  ok('拓竹行仍显示"连接"按钮', !!(bambooRow && bambooRow.querySelector('[data-act="add-result"]')));

  // 移除离线：只验证确认清单，不做真实删除
  if (btn('prune')) {
    btn('prune').click();
    let modal = null;
    for (let i = 0; i < 12 && !modal; i++) {
      await wait(200);
      modal = Array.from(document.querySelectorAll('.modal')).find((m) => /移除离线设备/.test(m.textContent || '')) || null;
    }
    out.pruneDialog = !!modal;
    out.pruneItems = modal ? Array.from(modal.querySelectorAll('.modal-item')).map((n) => n.textContent.trim()) : [];
    ok('移除离线走确认清单', !!modal);
    if (modal) {
      modal.querySelector('[data-role="cancel"]')?.click();
      await wait(300);
    }
  }

  // 一键整理：确认清单里应是可添加项 + 移除项；取消不写数据
  const devicesBefore = diag.devices;
  if (btn('tidy')) {
    btn('tidy').click();
    let modal = null;
    for (let i = 0; i < 40 && !modal; i++) {
      await wait(400);
      modal = Array.from(document.querySelectorAll('.modal')).find((m) => /一键整理设备/.test(m.textContent || '')) || null;
    }
    out.tidyDialog = !!modal;
    out.tidyItems = modal ? Array.from(modal.querySelectorAll('.modal-item')).map((n) => n.textContent.trim()) : [];
    ok('一键整理走确认清单', !!modal, out.tidyItems);
    if (modal) {
      ok('清单里只批量添加无需访问码的设备', out.tidyItems.every((t) => !/拓竹/.test(t)), out.tidyItems);
      modal.querySelector('[data-role="cancel"]')?.click();
      await wait(400);
    }
  }
  const after = window.__printshelfDeviceHub ? window.__printshelfDeviceHub() : {};
  ok('取消后设备数量不变', after.devices === devicesBefore, { before: devicesBefore, after: after.devices });

  out.ok = out.checks.every((c) => c.pass);
} catch (e) {
  out.error = (e && e.stack) || String(e);
  out.ok = false;
}
return out;
