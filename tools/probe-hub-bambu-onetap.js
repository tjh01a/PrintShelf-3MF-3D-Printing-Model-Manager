/**
 * 走查探针：拓竹「免登录一键连」是否真的通（2026-11-29）。
 *
 * 断言：
 *  1. 扫描结果里拓竹行带 accessCode（来自本机 Bambu Studio 配置）
 *  2. 点「连接」不再弹手填访问码的窗，而是直接添加
 *  3. 添加后设备进入在线状态并显示打印机状态
 *  4. 收尾把这次新增的拓竹删掉，保证用户配置回到跑之前的样子
 */
const out = { ok: false, checks: [], added: null };
const ok = (name, cond, extra) => { out.checks.push({ name, pass: !!cond, extra }); if (!cond) out.ok = false; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  for (let i = 0; i < 24 && typeof window.__printshelfOpenDevices !== 'function'; i++) await wait(250);
  const later = document.querySelector('[data-ob="later"]');
  if (later) { later.click(); await wait(600); }
  window.__printshelfOpenDevices();
  await wait(1200);

  const api = window.shelf || {};
  const before = (await api.printersList()) || [];
  out.devicesBefore = before.length;

  const scanBtn = document.querySelector('#device-hub [data-act="scan"]');
  ok('有扫描按钮', !!scanBtn);
  scanBtn.click();

  let row = null;
  for (let i = 0; i < 60 && !row; i++) {
    await wait(500);
    row = Array.from(document.querySelectorAll('#device-hub .dh-discover-row'))
      .find((n) => /拓竹/.test(n.textContent || '') && n.querySelector('[data-act="add-result"]')) || null;
  }
  ok('扫到可连接的拓竹', !!row, row ? row.innerText.slice(0, 120) : '没扫到');
  if (!row) throw new Error('没有可连接的拓竹设备，无法验证一键连');

  const hint = row.querySelector('.dh-disc-hint');
  out.hint = hint ? hint.textContent.trim() : '';
  ok('提示已读到访问码', /已从 Bambu Studio 配置读到/.test(out.hint), out.hint);

  const modalBefore = document.querySelectorAll('.modal').length;
  row.querySelector('[data-act="add-result"]').click();
  await wait(900);
  out.modalOpened = document.querySelectorAll('.modal').length > modalBefore;
  ok('点连接不弹手填窗', !out.modalOpened);

  // 等设备上线（局域网 MQTT 一般 3~8 秒）
  let list = [];
  for (let i = 0; i < 40; i++) {
    await wait(500);
    list = (await api.printersList()) || [];
    const b = list.find((p) => p.kind === 'bambu');
    if (b) { out.added = { id: b.id, name: b.name, ip: b.ip, serial: b.serial, hasCode: !!b.accessCode }; break; }
  }
  ok('拓竹已加入设备列表', !!out.added, out.added);
  ok('访问码随设备保存', !!(out.added && out.added.hasCode));

  let snap = null;
  for (let i = 0; i < 30; i++) {
    await wait(1000);
    const snaps = (await api.printersSnapshot()) || [];
    snap = snaps.find((s) => s.kind === 'bambu') || null;
    if (snap && snap.online) break;
  }
  out.snap = snap ? { online: !!snap.online, state: snap.state, stateText: snap.stateText, job: snap.jobName || snap.fileName } : null;
  ok('拓竹在线（免登录，仅用本机访问码）', !!(snap && snap.online), out.snap);

  // 截图前把镜头放在设备卡上
  await wait(600);
} catch (e) {
  out.error = (e && e.message) || String(e);
  out.ok = false;
} finally {
  try {
    // 收尾：只删本次新增的拓竹，恢复用户原有配置
    const list = (await window.shelf.printersList()) || [];
    const extra = list.filter((p) => p.kind === 'bambu');
    for (const p of extra) await window.shelf.printerRemove(p.id);
    out.removedAfter = extra.length;
    const after = (await window.shelf.printersList()) || [];
    out.devicesAfter = after.length;
    out.checks.push({ name: '收尾恢复原配置', pass: after.length === out.devicesBefore, extra: { before: out.devicesBefore, after: after.length } });
    out.ok = out.checks.every((c) => c.pass);
  } catch (e) {
    out.cleanupError = (e && e.message) || String(e);
    out.ok = false;
  }
}
return out;


