(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[mosaic]', ...a);
  for (let i = 0; i < 90; i++) {
    if (document.querySelector('#content .card')) break;
    await wait(200);
  }
  const root = document.documentElement;
  const content = document.querySelector('#content');
  const cards = Array.from(document.querySelectorAll('#content .card'));
  log('dataset.mosaic', root.dataset.mosaic || '(unset)');
  log('content-class', content ? content.className : 'NO CONTENT');
  if (content) {
    const cs = getComputedStyle(content);
    log('grid-auto-rows', cs.gridAutoRows, '| flow', cs.gridAutoFlow,
      '| cols', cs.gridTemplateColumns.split(' ').length);
    log('overflow', cs.overflow, '| flying', content.dataset.flying || '0');
  }
  const dist = {};
  for (const c of cards) {
    const t = c.dataset.tier || '(none)';
    dist[t] = (dist[t] || 0) + 1;
  }
  log('cards', cards.length, '| tiers', JSON.stringify(dist));
  const rects = cards.slice(0, 14).map((c) => {
    const r = c.getBoundingClientRect();
    return (c.dataset.tier || '-') + (c.dataset.shape ? '/' + c.dataset.shape : '') +
      ':' + Math.round(r.width) + 'x' + Math.round(r.height);
  });
  log('rects', rects.join(' '));
  const sizes = new Set(cards.map((c) => {
    const r = c.getBoundingClientRect();
    return Math.round(r.width) + 'x' + Math.round(r.height);
  }));
  log('distinct-sizes', sizes.size);
  log('extra-nodes', document.querySelectorAll('#content .card-extra').length);
  log('running-animations', document.getAnimations ? document.getAnimations().length : 'n/a');
  // 动画结束后 transform 必须回到 none（不能给 hover 上浮留残留）
  await wait(1400);
  const tf = cards.slice(0, 6).map((c) => getComputedStyle(c).transform);
  log('transform-after', tf.join(' | '));
  log('scrollHeight', content ? content.scrollHeight : '-', '| scrollTop', content ? content.scrollTop : '-');
})();
