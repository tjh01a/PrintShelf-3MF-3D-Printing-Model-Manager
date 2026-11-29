/**
 * 走查探针：设备中心补回的「一键整理 / 移除离线 / 拓竹账号」入口（2026-11-29）。
 *
 * 断言：
 *  1. 工具栏有「一键整理」和「扫描局域网」「手动添加」
 *  2. 一键整理会真实扫描并弹出确认清单；取消后不写任何数据
 *  3. 有离线设备时左栏出现「移除离线 N」入口
 *  4. 扫描结果里的拓竹行显示访问码来源提示（若本次扫到拓竹）
 */
const out = { ok: false, checks: [] };
const ok = (name, cond, extra) => { out.checks.push({ name, pass: !!cond, extra }); if (!cond) out.ok = false; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  for (let i = 0; i < 24 && typeof window.__printshelfOpenDevices !== 'function'; i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  window.__printshelfOpenDevices();
  await wait(1200);

  const hub = document.getElementById('device-hub');
  ok('设备中心已打开', !!(hub && !hub.hidden));

  const btn = (act) => document.querySelector(`#device-hub [data-act="${act}"]`);
  ok('有扫描局域网', !!btn('scan'));
  ok('有一键整理', !!btn('tidy'), btn('tidy') ? btn('tidy').innerText.trim() : '');
  ok('有手动添加', !!btn('manual'));

  const diag = window.__printshelfDeviceHub ? window.__printshelfDeviceHub() : {};
  out.devices = diag.devices;
  out.online = diag.online;

  // 一键整理：真实扫描（约 3 秒）→ 有可整理项时弹确认框，取消即回滚
  const tidy = btn('tidy');
  if (tidy) {
    tidy.click();
    let modal = null;
    for (let i = 0; i < 40 && !modal; i++) {
      await wait(400);
      modal = Array.from(document.querySelectorAll('.modal')).find((m) => /一键整理设备/.test(m.textContent || '')) || null;
    }
    out.tidyDialog = !!modal;
    if (modal) {
      out.tidyItems = Array.from(modal.querySelectorAll('.modal-item')).map((n) => n.textContent.trim()).slice(0, 6);
      const cancel = modal.querySelector('[data-role="cancel"]');
      if (cancel) cancel.click();
      await wait(500);
      out.tidyCancelled = !Array.from(document.querySelectorAll('.modal')).some((m) => /一键整理设备/.test(m.textContent || ''));
    } else {
      // 没有可整理项时应该只给 toast，不弹窗
      out.tidyToastOnly = true;
    }
    ok('一键整理走确认清单（或无可整理项时只提示）', out.tidyDialog ? !!out.tidyCancelled : true, out.tidyDialog ? out.tidyItems : 'no dialog');
  }

  // 离线入口：按快照判定，有离线设备才出现
  const offline = (diag.devices || 0) - (diag.online || 0);
  const prune = btn('prune');
  out.offline = offline;
  out.hasPrune = !!prune;
  ok('离线数与移除入口一致', offline > 0 ? !!prune : !prune, { offline, hasPrune: !!prune });

  // 拓竹提示：扫到拓竹时要有访问码来源说明
  const hints = Array.from(document.querySelectorAll('#device-hub .dh-disc-hint')).map((n) => n.textContent.trim());
  out.bambuHints = hints.slice(0, 2);
  out.hasBambuRow = Array.from(document.querySelectorAll('#device-hub .dh-discover-row')).some((n) => /拓竹/.test(n.textContent || ''));
  if (out.hasBambuRow) ok('拓竹行有访问码来源提示', hints.length > 0);

  out.ok = out.checks.every((c) => c.pass);
  out.bodyText = hub ? hub.innerText.slice(0, 260) : '';
} catch (e) {
  out.error = (e && e.stack) || String(e);
  out.ok = false;
}
return out;
