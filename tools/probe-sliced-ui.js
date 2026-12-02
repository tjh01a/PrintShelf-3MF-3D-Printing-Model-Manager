/**
 * 27 · 切片模型截图/交互探针（隔离数据目录，不碰真实库）。
 * 运行：node launch.js --capture=<png> --ui-script=tools/probe-sliced-ui.js
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(step || 80);
  }
  return null;
}
const q = (s) => document.querySelector(s);
const out = { ok: false, checks: {} };

try {
  // 空模型库会弹首次引导，会遮住截图；先跳过（只影响隔离数据目录）。
  const skip = await waitFor(() => q('[data-ob="later"]'), 2500);
  if (skip) {
    skip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(350);
  }
  const entry = await waitFor(() => q('[data-smart="sliced"]'), 12000);
  if (!entry) return { ok: false, error: '侧栏没有切片模型入口' };
  entry.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

  const cards = await waitFor(() => {
    const n = document.querySelectorAll('#content .sliced-card');
    return n.length ? Array.from(n) : null;
  }, 12000);
  await sleep(900);

  const title = q('#view-title') ? q('#view-title').textContent : '';
  const subtitle = q('#view-subtitle') ? q('#view-subtitle').textContent : '';
  const stats = Array.from(document.querySelectorAll('#stats-cells .stat')).map((el) => el.textContent.trim());
  const images = Array.from(document.querySelectorAll('#content .sliced-card .card-img')).map((img) => ({
    src: img.getAttribute('src'),
    complete: img.complete,
    w: img.naturalWidth,
    h: img.naturalHeight,
  }));
  const badges = Array.from(document.querySelectorAll('#content .sliced-card .slicer-badge')).map((el) => ({
    title: el.getAttribute('title'),
    img: el.querySelector('img') ? el.querySelector('img').getAttribute('src') : null,
    complete: el.querySelector('img') ? el.querySelector('img').complete : true,
  }));
  const heights = cards ? cards.map((el) => Math.round(el.getBoundingClientRect().height)) : [];
  out.badges = badges;
  out.cardHeights = heights;
  out.title = title;
  out.subtitle = subtitle;
  out.cardCount = cards ? cards.length : 0;
  out.stats = stats;
  out.images = images;
  out.activeNav = q('[data-smart="sliced"]') ? q('[data-smart="sliced"]').classList.contains('active') : false;
  out.noHorizontalOverflow = document.documentElement.scrollWidth <= innerWidth + 1;
  out.emptyHidden = q('#empty-state') ? q('#empty-state').hidden : true;
  out.checks.entry = !!entry;
  out.checks.cards = out.cardCount === 2;
  out.checks.title = title === '切片模型';
  out.checks.subtitle = /共\s*2\s*个切片/.test(subtitle);
  out.checks.thumbs = images.length === 2 && images.every((x) => x.src && x.src.startsWith('shelf://sliced/') && x.w > 0);
  out.checks.stats = stats.length >= 4;
  out.checks.noOverflow = out.noHorizontalOverflow;
  out.checks.slicerBadges = badges.length === 2 && badges.every((x) => x.title && x.complete);
  out.checks.equalHeights = heights.length === 2 && Math.max(...heights) - Math.min(...heights) <= 1;
  out.ok = Object.values(out.checks).every(Boolean);
  return out;
} catch (e) {
  return { ...out, error: (e && e.message) || String(e) };
}
