/**
 * 走查探针：设置 → 关于，确认软件更新卡片和自动检查状态正常。
 *   node launch.js --capture=data/update-ui.png --ui-script=tools/probe-update-ui.js
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(step || 100);
  }
  return null;
}
const q = (s) => document.querySelector(s);
const out = { ok: false, checks: {} };

const btn = await waitFor(() => q('#btn-settings'), 15000);
if (!btn) return { ok: false, error: '设置按钮没出现' };
btn.click();

const tab = await waitFor(() => q('[data-tab="about"]'), 6000);
if (!tab) return { ok: false, error: '找不到「关于」tab' };
tab.click();

const card = await waitFor(() => q('#settings-content .update-card'), 8000);
if (!card) return { ok: false, error: '更新卡片没有渲染' };
await waitFor(() => !q('#settings-content .update-spinner'), 12000);
await sleep(300);

const finalCard = q('#settings-content .update-card') || card;
const sectionText = ((finalCard.closest('.settings-section') || {}).textContent || '').replace(/\s+/g, ' ');
const text = finalCard.textContent.replace(/\s+/g, ' ');
out.text = text.slice(0, 700);
out.checks.hasTitle = /软件更新|Software Update/.test(sectionText);
out.checks.hasCurrent = /当前版本|Current version/.test(text);
out.checks.hasCheckButton = !!finalCard.querySelector('[data-act="update-check"]');
out.checks.hasResult = /已是最新版本|发现新版本|检查更新失败|You're up to date|New version available|Check for updates/.test(text);
out.checks.noError = !finalCard.querySelector('.update-error');
out.checks.privacy = /只有你打开「关于」页或点「检查更新」时才会访问 GitHub|GitHub is contacted only when you open About/.test(
  (q('#settings-content') || {}).textContent || ''
);
out.sectionText = (q('#settings-content') || {}).textContent.replace(/\s+/g, ' ').slice(0, 1000);
out.ok = Object.values(out.checks).every(Boolean);
return out;
