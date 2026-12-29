'use strict';

const CFG = Object.assign({
  cloudUrl: '',
  cloudAnonKey: '',
  siteName: 'PrintShelf 创意工坊',
  githubRepo: 'tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager',
  githubUrl: 'https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager',
  protocolScheme: 'printshelf',
}, window.PRINTSHELF_SITE_CONFIG || {});

const KIND_LABELS = { filament: '耗材卡', preset: '参数卡', benchmark: '标准测试件' };
const KIND_ACCENTS = { preset: '#2563eb', filament: '#e11d48', benchmark: '#059669' };
const PRESET_TAGS = {
  preset: ['手办精细', '强韧结构', '高速省时', '无支撑', '树状支撑', '螺旋体填充', '防层纹', '多色省料', '0.2喷嘴', '0.4喷嘴', '拓竹A1', '拓竹P1/X1', '创想三维', '快造U1'],
  filament: ['PLA', 'PLA+', '哑光PLA', '丝绸Silk', 'PETG', 'ABS/ASA', 'TPU软料', '高性价比', '官方耗材', '国产平替', '不拉丝', '高速料'],
  benchmark: ['小船', '拉丝回抽', '温度塔', '悬垂桥接', '公差间隙', '首层调平', '流量校准', '支撑测试', '15分钟快测'],
};

const DEMO_CARDS = [
  {
    id: 'demo-preset-1',
    kind: 'preset',
    name: '手办 0.12mm 极致细腻 · 螺旋体防层纹',
    author: 'PrintShelf官方',
    tags: ['手办精细', '螺旋体填充', '树状支撑', '拓竹A1'],
    basePreset: '0.20mm Standard',
    printerModel: 'Bambu Lab A1 / P1S',
    nozzleDiameter: '0.4',
    filamentType: 'PLA',
    diffParams: [
      { label: '层高', displayValue: '0.12 mm', defaultValue: '0.2 mm' },
      { label: '稀疏填充图案', displayValue: '螺旋体', defaultValue: '网格' },
      { label: '外墙速度', displayValue: '60 mm/s', defaultValue: '200 mm/s' },
      { label: '支撑类型', displayValue: '树状(自动)', defaultValue: '普通' },
    ],
    note: '适合 15cm 人物手办打印，外墙降速至 60mm/s 明显消除振纹，树状支撑易拆不留疤。',
    likes: 128,
    dislikes: 2,
    downloads: 462,
    cardStyle: { accent: '#2563eb', badge: '0.4喷嘴直打' },
  },
  {
    id: 'demo-filament-1',
    kind: 'filament',
    name: 'JAYO 哑光 PLA · 性价比口粮参数',
    author: '胶佬阿明',
    tags: ['哑光PLA', '高性价比', '国产平替', '不拉丝'],
    brand: 'JAYO',
    filamentType: '哑光',
    color: '#334155',
    pricePerKg: 42,
    nozzleTemp: '215',
    bedTemp: '60',
    flowRatio: '0.96',
    maxVolumetricSpeed: '18',
    retraction: '0.8 mm / 35 mm/s',
    channelName: '拼多多旗舰店',
    note: '流量调到 0.96 后顶面非常平滑，几乎不拉丝，适合大件摆件与手办白模。',
    likes: 94,
    dislikes: 1,
    downloads: 315,
    cardStyle: { accent: '#e11d48', badge: '¥42/kg' },
  },
  {
    id: 'demo-benchmark-1',
    kind: 'benchmark',
    name: '15 分钟快速拉丝 + 悬垂综合测试塔',
    author: '创想玩家07',
    tags: ['拉丝回抽', '悬垂桥接', '15分钟快测'],
    testType: 'stringing',
    modelFileName: 'fast_stringing_overhang_test.3mf',
    weightG: 6.8,
    printTimeMin: 15,
    guide: '观察两根细柱之间是否有拉丝，若拉丝明显可提高回抽长度 0.2mm 或降温 5℃。',
    likes: 73,
    dislikes: 0,
    downloads: 289,
    cardStyle: { accent: '#059669', badge: '15分钟' },
  },
];

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makePlaceholderSvg(card) {
  const accent = (card.cardStyle && card.cardStyle.accent) || KIND_ACCENTS[card.kind] || '#4f46e5';
  const title = KIND_LABELS[card.kind] || '卡片';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 420">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${accent}" stop-opacity="0.22"/><stop offset="100%" stop-color="${accent}" stop-opacity="0.05"/></linearGradient></defs>` +
    `<rect width="640" height="420" fill="url(#g)"/>` +
    `<circle cx="320" cy="185" r="56" fill="${accent}" fill-opacity="0.16"/>` +
    `<text x="320" y="196" text-anchor="middle" font-family="sans-serif" font-size="30" font-weight="700" fill="${accent}">${title}</text>` +
    `<text x="320" y="255" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#64748b">PrintShelf 创意工坊</text>` +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function getVoterToken() {
  const key = 'printshelf_web_voter_token';
  try {
    let v = localStorage.getItem(key);
    if (!v || v.length < 12) {
      v = 'web_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem(key, v);
    }
    return v;
  } catch (_) {
    return 'web_anon_' + Date.now().toString(36);
  }
}

function loadVotes() {
  try {
    const o = JSON.parse(localStorage.getItem('printshelf_web_votes') || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch (_) { return {}; }
}
function saveVotes(map) {
  try { localStorage.setItem('printshelf_web_votes', JSON.stringify(map || {})); } catch (_) {}
}

const state = {
  page: 'workshop',      // 'workshop' | 'about'
  kind: 'all',           // 'all' | 'preset' | 'filament' | 'benchmark'
  tag: '',
  keyword: '',
  sort: 'latest',
  items: [],
  pageNo: 1,
  hasMore: false,
  loading: false,
  error: '',
  isDemo: !(CFG.cloudUrl && CFG.cloudAnonKey),
  votes: loadVotes(),
  voterToken: getVoterToken(),
  adminSecret: '',       // 仅存在内存，关闭页面即清
  release: null,
  modal: null,
};

function cleanBaseUrl(u) { return String(u || '').trim().replace(/\/+$/, ''); }
function isConfigured() { return !!(cleanBaseUrl(CFG.cloudUrl) && String(CFG.cloudAnonKey || '').trim()); }

function sbHeaders(extra = {}) {
  const key = String(CFG.cloudAnonKey || '').trim();
  const h = Object.assign({ apikey: key }, extra);
  if (!key.startsWith('sb_publishable_')) {
    h.Authorization = 'Bearer ' + key;
  }
  return h;
}

function publicAsset(bucket, rawPath) {
  if (!rawPath) return '';
  if (/^https?:\/\//i.test(rawPath)) return rawPath;
  const base = cleanBaseUrl(CFG.cloudUrl);
  const p = String(rawPath).replace(/^\/+/, '');
  if (p.startsWith('workshop-img/') || p.startsWith('workshop-3mf/')) {
    return `${base}/storage/v1/object/public/${p}`;
  }
  return `${base}/storage/v1/object/public/${bucket}/${p}`;
}

function mapCardRow(row) {
  const payload = (row.payload && typeof row.payload === 'object') ? row.payload : {};
  const tags = Array.isArray(row.tags) && row.tags.length ? row.tags : (Array.isArray(payload.tags) ? payload.tags : []);
  return Object.assign({}, payload, {
    id: String(row.id),
    kind: row.kind,
    name: row.name,
    author: row.author || '社区玩家',
    tags,
    coverUrl: row.cover_url ? publicAsset('workshop-img', row.cover_url) : '',
    compareUrl: row.compare_url ? publicAsset('workshop-img', row.compare_url) : '',
    modelUrl: row.model_url ? publicAsset('workshop-3mf', row.model_url) : '',
    likes: Number(row.likes) || 0,
    dislikes: Number(row.dislikes) || 0,
    downloads: Number(row.downloads) || 0,
    createdAt: row.created_at || '',
  });
}

function showToast(msg, type = '') {
  const host = document.getElementById('toast-host');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' ' + type : '');
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => { el.remove(); }, 3400);
}

function tagsForCurrentKind() {
  if (state.kind !== 'all' && PRESET_TAGS[state.kind]) return PRESET_TAGS[state.kind];
  return [
    ...PRESET_TAGS.preset.slice(0, 6),
    ...PRESET_TAGS.filament.slice(0, 4),
    ...PRESET_TAGS.benchmark.slice(0, 3),
  ];
}

/* ==================== 数据拉取（Supabase 只读 + GitHub Releases） ==================== */

async function fetchCards({ append = false } = {}) {
  const pageNo = append ? state.pageNo + 1 : 1;
  state.loading = true;
  state.error = '';
  if (!append) { state.pageNo = 1; state.hasMore = false; }
  renderPage();

  if (!isConfigured()) {
    state.isDemo = true;
    let list = DEMO_CARDS.slice();
    if (state.kind !== 'all') list = list.filter((c) => c.kind === state.kind);
    if (state.tag) list = list.filter((c) => (c.tags || []).includes(state.tag));
    if (state.keyword.trim()) {
      const k = state.keyword.trim().toLowerCase();
      list = list.filter((c) => JSON.stringify(c).toLowerCase().includes(k));
    }
    if (state.sort === 'downloads') list.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
    if (state.sort === 'likes') list.sort((a, b) => (b.likes || 0) - (a.likes || 0));
    state.items = list;
    state.loading = false;
    state.hasMore = false;
    renderAll();
    return;
  }

  state.isDemo = false;
  const pageSize = 24;
  const from = (pageNo - 1) * pageSize;
  const to = from + pageSize - 1;
  const params = new URLSearchParams();
  params.set('select', 'id,kind,name,author,tags,payload,cover_url,compare_url,model_url,likes,dislikes,downloads,created_at');
  params.set('status', 'eq.published');
  if (state.kind !== 'all') params.set('kind', 'eq.' + state.kind);
  if (state.tag) {
    const cleanTag = state.tag.replace(/[{}",\\]/g, '').slice(0, 24);
    params.set('tags', `cs.{"${cleanTag}"}`);
  }
  const kw = state.keyword.trim().replace(/["(),*%\\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (kw) {
    const q = `"*${kw}*"`;
    params.set('or', `(name.ilike.${q},author.ilike.${q},search_text.ilike.${q})`);
  }
  if (state.sort === 'downloads') params.set('order', 'downloads.desc,created_at.desc');
  else if (state.sort === 'likes') params.set('order', 'likes.desc,created_at.desc');
  else params.set('order', 'created_at.desc');

  try {
    const res = await fetch(`${cleanBaseUrl(CFG.cloudUrl)}/rest/v1/workshop_cards?${params.toString()}`, {
      headers: sbHeaders({ Range: `${from}-${to}` }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const rows = await res.json();
    const mapped = (Array.isArray(rows) ? rows : []).map(mapCardRow);
    state.items = append ? state.items.concat(mapped) : mapped;
    state.pageNo = pageNo;
    state.hasMore = mapped.length === pageSize;
  } catch (e) {
    state.error = '加载云端创意工坊失败：' + ((e && e.message) || '网络异常');
    if (!append) state.items = [];
  } finally {
    state.loading = false;
    renderAll();
  }
}

async function fetchCardById(id) {
  if (!isConfigured()) {
    return DEMO_CARDS.find((c) => c.id === id) || null;
  }
  const params = new URLSearchParams();
  params.set('select', 'id,kind,name,author,tags,payload,cover_url,compare_url,model_url,likes,dislikes,downloads,created_at');
  params.set('id', 'eq.' + id);
  params.set('status', 'eq.published');
  params.set('limit', '1');
  const res = await fetch(`${cleanBaseUrl(CFG.cloudUrl)}/rest/v1/workshop_cards?${params.toString()}`, {
    headers: sbHeaders(),
  });
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows[0] ? mapCardRow(rows[0]) : null;
}

async function fetchLatestRelease() {
  if (state.release) return state.release;
  const fallback = {
    version: '最新版',
    publishedAt: '',
    setupUrl: CFG.githubUrl + '/releases/latest',
    setupName: 'PrintShelf Windows 安装包 (.exe)',
    setupSize: '',
    portableUrl: CFG.githubUrl + '/releases/latest',
    notes: '',
  };
  try {
    const res = await fetch(`https://api.github.com/repos/${CFG.githubRepo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) { state.release = fallback; return fallback; }
    const data = await res.json();
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const setup = assets.find((a) => /-setup\.exe$/i.test(a.name || '')) || assets.find((a) => /\.exe$/i.test(a.name || ''));
    const portable = assets.find((a) => /-portable\.zip$/i.test(a.name || ''));
    const fmtSize = (b) => b ? ((b / 1024 / 1024).toFixed(1) + ' MB') : '';
    state.release = {
      version: data.tag_name || data.name || '最新版',
      publishedAt: data.published_at ? data.published_at.slice(0, 10) : '',
      setupUrl: (setup && setup.browser_download_url) || data.html_url || fallback.setupUrl,
      setupName: (setup && setup.name) || fallback.setupName,
      setupSize: fmtSize(setup && setup.size),
      portableUrl: (portable && portable.browser_download_url) || data.html_url || fallback.portableUrl,
      notes: String(data.body || '').slice(0, 600),
    };
  } catch (_) {
    state.release = fallback;
  }
  if (state.page === 'about') renderPage();
  return state.release;
}

/* ==================== 互动（点赞/点踩、唤起客户端、管理员删卡） ==================== */

async function voteCard(card, want) {
  const cur = Number(state.votes[card.id] || 0);
  const next = cur === want ? 0 : want;

  if (state.isDemo || !isConfigured()) {
    if (cur === 1) card.likes = Math.max(0, (card.likes || 0) - 1);
    if (cur === -1) card.dislikes = Math.max(0, (card.dislikes || 0) - 1);
    if (next === 1) card.likes = (card.likes || 0) + 1;
    if (next === -1) card.dislikes = (card.dislikes || 0) + 1;
    if (next) state.votes[card.id] = next; else delete state.votes[card.id];
    saveVotes(state.votes);
    renderPage();
    renderModal();
    showToast(next === 1 ? '已点赞（演示模式）' : (next === -1 ? '已点踩（演示模式）' : '已取消表态'));
    return;
  }

  try {
    const res = await fetch(`${cleanBaseUrl(CFG.cloudUrl)}/rest/v1/rpc/vote_workshop_card`, {
      method: 'POST',
      headers: sbHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_card_id: card.id,
        p_voter_token: state.voterToken,
        p_vote: next,
      }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    card.likes = Number(data && data.likes) || 0;
    card.dislikes = Number(data && data.dislikes) || 0;
    if (data && data.my_vote) state.votes[card.id] = data.my_vote;
    else delete state.votes[card.id];
    saveVotes(state.votes);
    renderPage();
    renderModal();
  } catch (e) {
    showToast('投票失败，请稍后重试', 'err');
  }
}

function triggerClientProtocol(path) {
  const url = `${CFG.protocolScheme}://${path}`;
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.src = url;
  document.body.appendChild(iframe);
  setTimeout(() => iframe.remove(), 1800);
}

function openClientDownloadCard(card) {
  if (state.isDemo || String(card.id).startsWith('demo-')) {
    showToast('当前为演示预览数据，上线 Supabase 后点击即可一键唤起 PrintShelf 下载！');
    return;
  }
  triggerClientProtocol(`workshop/import?id=${encodeURIComponent(card.id)}`);
  if (state.modal && state.modal.type === 'detail') {
    state.modal.launched = true;
    renderModal();
  }
  showToast('正在唤起 PrintShelf 客户端下载该卡片…', 'ok');
}

function openClientUploadGuide() {
  triggerClientProtocol('workshop/upload');
  state.modal = { type: 'upload-guide' };
  renderModal();
}

async function verifyAdmin(secret) {
  if (!isConfigured()) {
    showToast('请先在 config.js 填入 Supabase 地址后再使用管理员功能', 'err');
    return;
  }
  try {
    const res = await fetch(`${cleanBaseUrl(CFG.cloudUrl)}/rest/v1/rpc/admin_verify`, {
      method: 'POST',
      headers: sbHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_secret: secret }),
    });
    const ok = await res.json();
    if (ok === true) {
      state.adminSecret = secret;
      state.modal = null;
      renderAll();
      showToast('管理员模式已解锁（仅当前会话有效）', 'ok');
    } else {
      showToast('管理员口令不正确', 'err');
    }
  } catch (_) {
    showToast('验证失败，请检查网络连接', 'err');
  }
}

async function adminManageCard(card, action) {
  if (!state.adminSecret) {
    state.modal = { type: 'admin' };
    renderModal();
    return;
  }
  const label = action === 'delete' ? '彻底删除' : '下架隐藏';
  if (!window.confirm(`确定要${label}卡片「${card.name}」吗？`)) return;
  try {
    const res = await fetch(`${cleanBaseUrl(CFG.cloudUrl)}/rest/v1/rpc/admin_manage_card`, {
      method: 'POST',
      headers: sbHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        p_card_id: card.id,
        p_action: action,
        p_secret: state.adminSecret,
      }),
    });
    if (!res.ok) throw new Error('操作失败');
    state.modal = null;
    showToast(`已${label}「${card.name}」`, 'ok');
    await fetchCards({ append: false });
  } catch (_) {
    showToast('管理操作失败，请重新验证口令', 'err');
  }
}

/* ==================== 渲染视图 ==================== */

function renderSidebarState() {
  document.querySelectorAll('[data-nav-page]').forEach((el) => {
    const p = el.dataset.navPage;
    const k = el.dataset.navKind;
    const active = p === state.page && (p !== 'workshop' || k === state.kind);
    el.classList.toggle('active', active);
  });
  const cnt = document.getElementById('nav-cnt-all');
  if (cnt) cnt.textContent = state.items.length ? String(state.items.length) : '0';

  const sideTags = document.getElementById('sidebar-hot-tags');
  if (sideTags) {
    sideTags.innerHTML = tagsForCurrentKind().slice(0, 10).map((tg) =>
      `<button type="button" class="side-tag${state.tag === tg ? ' active' : ''}" data-tag="${esc(tg)}">#${esc(tg)}</button>`
    ).join('');
  }

  const adm = document.getElementById('btn-admin');
  if (adm) {
    adm.classList.toggle('is-admin-on', !!state.adminSecret);
    adm.textContent = state.adminSecret ? '🛡 管理中' : '🛡 管理';
  }

  const titleEl = document.getElementById('topbar-title');
  if (titleEl) {
    titleEl.textContent = state.page === 'about'
      ? '介绍与下载 PrintShelf'
      : (state.kind === 'all' ? '创意工坊首页' : KIND_LABELS[state.kind]);
  }
  const searchWrap = document.getElementById('topbar-search-wrap');
  if (searchWrap) searchWrap.style.display = state.page === 'workshop' ? '' : 'none';
}

function cardChips(card) {
  if (card.kind === 'preset') {
    return (card.diffParams || []).slice(0, 3).map((p) => `${p.label} ${p.displayValue || p.value || ''}`);
  }
  if (card.kind === 'filament') {
    const out = [];
    if (card.nozzleTemp) out.push(`喷嘴 ${card.nozzleTemp}℃`);
    if (card.bedTemp) out.push(`热床 ${card.bedTemp}℃`);
    if (card.flowRatio) out.push(`流量 ${card.flowRatio}`);
    return out;
  }
  const out = [];
  if (card.printTimeMin) out.push(`约 ${card.printTimeMin} 分钟`);
  if (card.weightG) out.push(`${card.weightG}g`);
  return out;
}

function renderCard(card) {
  const accent = (card.cardStyle && card.cardStyle.accent) || KIND_ACCENTS[card.kind] || '#4f46e5';
  const cover = card.coverUrl || makePlaceholderSvg(card);
  const myVote = Number(state.votes[card.id] || 0);
  const chips = cardChips(card);
  const tags = (card.tags || []).slice(0, 3);
  const badge = card.cardStyle && card.cardStyle.badge
    ? `<span class="wcard-badge">${esc(card.cardStyle.badge)}</span>` : '';

  let sub = '';
  if (card.kind === 'filament') {
    const price = Number(card.pricePerKg) > 0 ? `¥${Number(card.pricePerKg).toFixed(0)}/kg` : '';
    sub = `<span class="fil-dot" style="background:${esc(card.color || '#64748b')}"></span>` +
      `<span>${esc(card.filamentType || 'PLA')}</span>` +
      (card.brand ? `<span>· ${esc(card.brand)}</span>` : '') +
      (price ? `<span>· <b>${esc(price)}</b></span>` : '');
  } else if (card.kind === 'preset') {
    sub = `<span>基于 ${esc(card.basePreset || '0.20mm Standard')}</span><span>· 改 ${Array.isArray(card.diffParams) ? card.diffParams.length : 0} 项</span>`;
  } else {
    sub = `<span>标准测试 3MF</span>${card.modelFileName ? `<span>· ${esc(card.modelFileName)}</span>` : ''}`;
  }

  return `<article class="wcard" style="--card-accent:${esc(accent)}" data-open-card="${esc(card.id)}">
    <div class="wcard-media">
      <img src="${esc(cover)}" alt="${esc(card.name)}" loading="lazy">
      <span class="wcard-kind">${esc(KIND_LABELS[card.kind] || '卡片')}</span>
      ${badge}
      ${state.adminSecret ? `<button type="button" class="wcard-admin-del" data-admin-del="${esc(card.id)}">🗑 删除</button>` : ''}
    </div>
    <div class="wcard-body">
      <div class="wcard-title" title="${esc(card.name)}">${esc(card.name)}</div>
      <div class="wcard-sub">${sub}</div>
      ${chips.length ? `<div class="wcard-chips">${chips.map((c) => `<span class="wcard-chip">${esc(c)}</span>`).join('')}</div>` : ''}
      ${tags.length ? `<div class="wcard-tags">${tags.map((tg) => `<span class="wcard-tag">#${esc(tg)}</span>`).join('')}</div>` : ''}
      <div class="wcard-foot">
        <span class="wcard-author" title="${esc(card.author)}">🪪 ${esc(card.author)}</span>
        <span class="wcard-stats">
          <button type="button" class="mini-vote${myVote === 1 ? ' is-up' : ''}" data-vote="1" data-cid="${esc(card.id)}" title="点赞">👍 ${card.likes || 0}</button>
          <button type="button" class="mini-vote${myVote === -1 ? ' is-down' : ''}" data-vote="-1" data-cid="${esc(card.id)}" title="点踩">👎 ${card.dislikes || 0}</button>
          <span title="下载数">⬇ ${card.downloads || 0}</span>
        </span>
      </div>
    </div>
  </article>`;
}

function renderWorkshopPage() {
  const tags = tagsForCurrentKind();
  const demoBar = state.isDemo
    ? `<div class="demo-notice">
        <span>✨ 当前为 <b>界面演示预览</b>（开发者在 <code>website/config.js</code> 填入免费 Supabase 地址后立即展示全网玩家真实卡片）</span>
        <button type="button" class="btn btn-sm" data-goto-about="1">查看客户端下载</button>
      </div>`
    : '';

  let listHtml = '';
  if (state.loading && !state.items.length) {
    listHtml = `<div class="empty-box"><h3>正在加载创意工坊卡片…</h3><p>请稍候片刻</p></div>`;
  } else if (state.error) {
    listHtml = `<div class="empty-box"><h3>加载失败</h3><p>${esc(state.error)}</p><button type="button" class="btn-primary" id="btn-retry">重新加载</button></div>`;
  } else if (!state.items.length) {
    listHtml = `<div class="empty-box"><h3>暂时没有匹配的卡片</h3><p>换个关键词或 TAG 试试，也可以打开 PrintShelf 客户端分享你的第一张调参卡。</p><button type="button" class="btn-primary" id="btn-reset-filters">清除筛选</button></div>`;
  } else {
    listHtml = `<div class="card-grid">${state.items.map(renderCard).join('')}</div>` +
      (state.hasMore ? `<div class="load-more"><button type="button" class="btn" id="btn-load-more"${state.loading ? ' disabled' : ''}>${state.loading ? '加载中…' : '加载更多卡片'}</button></div>` : '');
  }

  return `
    <section class="hero-banner">
      <div>
        <h1>PrintShelf 3D 打印创意工坊</h1>
        <p>浏览玩家实测的 <b>工艺参数卡</b>、<b>耗材温度卡</b> 与 <b>标准测试件</b>。点击任意卡片即可一键唤起 PrintShelf 客户端导入到你的 3MF 模型；为防恶意文件，上传请使用 PrintShelf 客户端。</p>
      </div>
      <div class="hero-actions">
        <button type="button" class="btn-primary" id="hero-upload">📤 用客户端上传卡片</button>
        <button type="button" class="btn" data-goto-about="1">💻 了解并下载 PrintShelf</button>
      </div>
    </section>
    ${demoBar}
    <div class="filter-bar">
      <div class="kind-pills">
        ${[['all', '全部卡片'], ['preset', '🎛 参数卡'], ['filament', '🧵 耗材卡'], ['benchmark', '🚤 标准测试件']].map(([k, l]) =>
          `<button type="button" class="kind-pill${state.kind === k ? ' active' : ''}" data-kind="${k}">${l}</button>`
        ).join('')}
      </div>
      <select class="sort-select" id="sort-select" aria-label="排序方式">
        <option value="latest"${state.sort === 'latest' ? ' selected' : ''}>最新发布</option>
        <option value="downloads"${state.sort === 'downloads' ? ' selected' : ''}>最多下载</option>
        <option value="likes"${state.sort === 'likes' ? ' selected' : ''}>最多点赞</option>
      </select>
    </div>
    <div class="tag-strip">
      <button type="button" class="tag-chip${!state.tag ? ' active' : ''}" data-tag="">全部 TAG</button>
      ${tags.map((tg) => `<button type="button" class="tag-chip${state.tag === tg ? ' active' : ''}" data-tag="${esc(tg)}">#${esc(tg)}</button>`).join('')}
    </div>
    ${listHtml}
  `;
}

function renderAboutPage() {
  const rel = state.release || {
    version: '获取最新版本中…',
    publishedAt: '',
    setupUrl: CFG.githubUrl + '/releases/latest',
    setupName: 'Windows 安装包 (.exe)',
    setupSize: '',
    portableUrl: CFG.githubUrl + '/releases/latest',
  };
  return `
    <section class="about-hero">
      <div class="about-pill">✨ 免费开源 · 本地 3D 打印模型库 & 创意工坊</div>
      <h1>PrintShelf · 让你的 3MF 模型库井井有条</h1>
      <p>专为 3D 打印玩家打造的本地桌面神器：极速索引 3MF / STL / GLB、悬停分盘预览、多版本按模型归组、拓竹 / Orca / 创想三维 / 快造 U1 一键转换直开、打印机实时监控与回执成本统计，以及与本官网打通的创意工坊。</p>
      <div class="dl-row">
        <a class="btn-dl-big" href="${esc(rel.setupUrl)}" target="_blank" rel="noopener noreferrer">
          <span>⬇ 一键下载 PrintShelf 最新版 (.exe)</span>
        </a>
        <a class="btn-gh-big" href="${esc(CFG.githubUrl)}" target="_blank" rel="noopener noreferrer">
          <span>⭐ GitHub 开源仓库</span>
        </a>
      </div>
      <div class="release-meta">
        <span>当前最新：<b>${esc(rel.version)}</b></span>
        ${rel.setupSize ? `<span>体积：${esc(rel.setupSize)}</span>` : ''}
        ${rel.publishedAt ? `<span>更新于 ${esc(rel.publishedAt)}</span>` : ''}
        <a href="${esc(rel.portableUrl)}" target="_blank" rel="noopener noreferrer">下载绿色便携版 (.zip)</a>
        <span>· Windows 首次运行如遇 SmartScreen，点「更多信息 → 仍要运行」即可</span>
      </div>
    </section>

    <h2 class="section-title">为什么 3D 打印玩家都在用 PrintShelf？</h2>
    <div class="feat-grid">
      <div class="feat-card">
        <div class="feat-ico">🗂</div>
        <h3>全格式本地索引 · 秒开预览</h3>
        <p>自动扫描 3MF / STL / GLB，数据 100% 留在本机；鼠标悬停卡片即可 Q 弹展开每一盘的高清缩略图与耗材颜色。</p>
      </div>
      <div class="feat-card">
        <div class="feat-ico">📚</div>
        <h3>按模型版本归组</h3>
        <p>人物分件与多版本迭代不再眼花缭乱，支持自动识别同款与拖拽合并，点击版本胶囊秒切不同版本。</p>
      </div>
      <div class="feat-card">
        <div class="feat-ico">🔀</div>
        <h3>多品牌切片软件一键直开</h3>
        <p>原生支持拓竹 Studio、官方 Orca、创想三维（自动转换机型并保留多色分盘）与快造 U1 一键格式转换。</p>
      </div>
      <div class="feat-card">
        <div class="feat-ico">🃏</div>
        <h3>右键提取参数卡 / 耗材卡</h3>
        <p>右键任意 3MF 模型即可一键抽出相对 0.20mm 默认改动过的工艺参数，或按多色槽位提取耗材温度卡存入工坊。</p>
      </div>
      <div class="feat-card">
        <div class="feat-ico">📊</div>
        <h3>设备监控与打印成本回执</h3>
        <p>局域网直连打印机看进度与温度曲线，自动记录每次打印克数、异常分类与耗材花费，一笔账清清楚楚。</p>
      </div>
      <div class="feat-card">
        <div class="feat-ico">🌐</div>
        <h3>官网与客户端无缝联动</h3>
        <p>在官网挑选社区大神的参数卡与耗材卡，点击下载自动唤起 PrintShelf 导入，再一键应用写入你自己的 3MF。</p>
      </div>
    </div>

    <h2 class="section-title">三步玩转 PrintShelf 创意工坊</h2>
    <div class="steps-grid">
      <div class="step-card">
        <div class="step-num">1</div>
        <h4>下载安装 PrintShelf 客户端</h4>
        <p>点击上方按钮安装最新版，安装时自动注册 <code>printshelf://</code> 唤起协议，所有模型留在本机安全可控。</p>
      </div>
      <div class="step-card">
        <div class="step-num">2</div>
        <h4>逛官网挑卡 → 一键唤起导入</h4>
        <p>在官网找到心仪的参数卡或耗材卡，点「用 PrintShelf 下载导入」，客户端自动弹出并存入「我的工坊」。</p>
      </div>
      <div class="step-card">
        <div class="step-num">3</div>
        <h4>设置你的工坊 ID 分享心得</h4>
        <p>在客户端设置中文/英文/数字工坊 ID，右键 3MF 提取卡片、勾选 TAG 即可安全发布到官网给全国玩家用。</p>
      </div>
    </div>
  `;
}

function renderPage() {
  const main = document.getElementById('page-main');
  if (!main) return;
  main.innerHTML = state.page === 'about' ? renderAboutPage() : renderWorkshopPage();
}

function renderModal() {
  const host = document.getElementById('modal-host');
  if (!host) return;
  if (!state.modal) { host.innerHTML = ''; return; }

  if (state.modal.type === 'detail') {
    const c = state.modal.card;
    const cover = c.coverUrl || makePlaceholderSvg(c);
    const myVote = Number(state.votes[c.id] || 0);
    const kv = [];
    if (c.kind === 'preset') {
      kv.push(['基准预设', c.basePreset || '0.20mm Standard']);
      kv.push(['改动项数', `${(c.diffParams || []).length} 项`]);
      kv.push(['适用机型', c.printerModel || '通用']);
      kv.push(['喷嘴 / 耗材', `${c.nozzleDiameter || '0.4'}mm · ${c.filamentType || 'PLA'}`]);
    } else if (c.kind === 'filament') {
      kv.push(['品牌 / 材质', `${c.brand || '自定义'} · ${c.filamentType || 'PLA'}`]);
      kv.push(['参考价格', Number(c.pricePerKg) > 0 ? `¥${c.pricePerKg}/kg` : '未填写']);
      kv.push(['喷嘴 / 热床', `${c.nozzleTemp || '—'}℃ / ${c.bedTemp || '—'}℃`]);
      kv.push(['流量比例', c.flowRatio || '—']);
      if (c.retraction) kv.push(['回抽建议', c.retraction]);
      if (c.channelName) kv.push(['购买渠道', c.channelName]);
    } else {
      kv.push(['测试模型', c.modelFileName || '3MF 测试件']);
      kv.push(['预估用料', c.weightG ? `${c.weightG} g` : '—']);
      kv.push(['预估耗时', c.printTimeMin ? `${c.printTimeMin} 分钟` : '—']);
    }

    const paramsHtml = c.kind === 'preset' && Array.isArray(c.diffParams) && c.diffParams.length
      ? `<h4 style="margin:12px 0 8px;font-size:13.5px">已修改工艺参数（仅展示改动项）</h4>
         <div class="param-table">${c.diffParams.map((p) =>
           `<div class="param-row"><span>${esc(p.label)}</span><span class="v">${esc(p.displayValue || p.value)}</span></div>`
         ).join('')}</div>` : '';

    const launchTip = state.modal.launched
      ? `<div class="launch-tip">⚡ 已向本机发送 <code>printshelf://</code> 唤起指令！如果你的电脑还没有安装 PrintShelf，请先 <a href="#/about" id="modal-go-dl" style="color:var(--accent);font-weight:700;text-decoration:underline">下载并安装最新版 PrintShelf (.exe)</a>。</div>`
      : '';

    host.innerHTML = `<div class="modal-bg" data-close-bg="1"><div class="modal">
      <div class="modal-head">
        <h2>${esc(c.name)}</h2>
        <button type="button" class="btn btn-sm" data-close-modal="1">✕</button>
      </div>
      <div class="modal-body">
        <div class="detail-top">
          <div class="detail-cover"><img src="${esc(cover)}" alt="${esc(c.name)}"></div>
          <div>
            <div class="wcard-sub" style="margin-bottom:8px">
              <span class="wcard-chip">${esc(KIND_LABELS[c.kind] || '卡片')}</span>
              <span>创作者：<b>${esc(c.author)}</b></span>
              <span>⬇ ${c.downloads || 0} 次下载</span>
            </div>
            ${(c.tags || []).length ? `<div class="wcard-tags" style="margin-bottom:8px">${c.tags.map((tg) => `<span class="wcard-tag">#${esc(tg)}</span>`).join('')}</div>` : ''}
            <div class="detail-kv">${kv.map(([k, v]) => `<div class="kv-box"><div class="kv-k">${esc(k)}</div><div class="kv-v">${esc(v)}</div></div>`).join('')}</div>
          </div>
        </div>
        ${paramsHtml}
        ${c.guide ? `<h4 style="margin:12px 0 6px;font-size:13.5px">判读指南</h4><div class="note-box">${esc(c.guide)}</div>` : ''}
        ${c.note ? `<h4 style="margin:12px 0 6px;font-size:13.5px">作者备注</h4><div class="note-box">${esc(c.note)}</div>` : ''}
        ${launchTip}
      </div>
      <div class="modal-foot">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-sm${myVote === 1 ? ' is-up' : ''}" data-modal-vote="1">👍 ${myVote === 1 ? '已赞' : '赞'} (${c.likes || 0})</button>
          <button type="button" class="btn btn-sm${myVote === -1 ? ' is-down' : ''}" data-modal-vote="-1">👎 ${myVote === -1 ? '已踩' : '踩'} (${c.dislikes || 0})</button>
          <button type="button" class="btn btn-sm" id="btn-copy-link">🔗 复制分享链接</button>
          ${state.adminSecret ? `<button type="button" class="btn btn-sm" data-admin-act="hide">👁 下架</button><button type="button" class="btn-danger btn-sm" data-admin-act="delete">🗑 删除</button>` : ''}
        </div>
        <button type="button" class="btn-primary" id="btn-open-in-app">⚡ 用 PrintShelf 下载导入</button>
      </div>
    </div></div>`;
    return;
  }

  if (state.modal.type === 'upload-guide') {
    host.innerHTML = `<div class="modal-bg" data-close-bg="1"><div class="modal is-narrow">
      <div class="modal-head"><h2>📤 通过 PrintShelf 客户端上传卡片</h2><button type="button" class="btn btn-sm" data-close-modal="1">✕</button></div>
      <div class="modal-body">
        <div class="note-box">为了防止恶意脚本、病毒与超大图片，创意工坊仅允许通过 <b>PrintShelf 桌面客户端</b> 安全上传卡片（自动压缩图片 ≤ 950KB，自动对 3MF 做防病毒体检）。

已尝试唤起你电脑上的 PrintShelf 客户端：
1. 若已安装：客户端将自动切到「我的工坊」，选择卡片点击上传并填好工坊 ID 即可发布；
2. 若尚未安装：点击下方按钮免费下载安装最新版客户端。</div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" data-close-modal="1">我知道了</button>
        <button type="button" class="btn-primary" id="guide-go-download">⬇ 去下载 PrintShelf 客户端</button>
      </div>
    </div></div>`;
    return;
  }

  if (state.modal.type === 'admin') {
    host.innerHTML = `<div class="modal-bg" data-close-bg="1"><div class="modal is-narrow">
      <div class="modal-head"><h2>🛡 开发者管理员入口</h2><button type="button" class="btn btn-sm" data-close-modal="1">✕</button></div>
      <div class="modal-body">
        ${state.adminSecret
          ? `<div class="note-box">管理员模式当前已激活（仅保留在本页面内存，刷新或关闭即失效）。现在你可以直接在卡片或详情页删除/下架违规卡片。</div>`
          : `<div class="field-col">
              <label>管理员私密口令（仅开发者在 Supabase SQL 中设置，不存前端代码）</label>
              <input type="password" id="admin-secret-input" placeholder="输入你的管理员口令">
            </div>`}
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" data-close-modal="1">取消</button>
        ${state.adminSecret
          ? `<button type="button" class="btn-danger" id="btn-admin-logout">退出管理员模式</button>`
          : `<button type="button" class="btn-primary" id="btn-admin-submit">验证解锁</button>`}
      </div>
    </div></div>`;
  }
}

function renderAll() {
  renderSidebarState();
  renderPage();
  renderModal();
}

/* ==================== 路由与事件绑定 ==================== */

async function syncFromHash() {
  const h = String(window.location.hash || '#/workshop');
  if (h.startsWith('#/about')) {
    state.page = 'about';
    state.modal = null;
    renderAll();
    fetchLatestRelease();
    return;
  }
  state.page = 'workshop';
  const cardMatch = /^#\/card\/([0-9a-zA-Z_-]+)$/.exec(h);
  if (!state.items.length) await fetchCards({ append: false });
  if (cardMatch) {
    const id = cardMatch[1];
    let card = state.items.find((c) => c.id === id);
    if (!card) card = await fetchCardById(id);
    if (card) {
      state.modal = { type: 'detail', card, launched: false };
      renderAll();
      return;
    }
  }
  renderAll();
}

function closeMobileSidebar() {
  document.getElementById('sidebar')?.classList.remove('is-open');
  const bd = document.getElementById('sidebar-backdrop');
  if (bd) bd.hidden = true;
}

function initEvents() {
  const gh = document.getElementById('nav-github');
  if (gh) gh.href = CFG.githubUrl;

  document.getElementById('brand-home')?.addEventListener('click', () => {
    state.kind = 'all'; state.tag = ''; state.page = 'workshop';
    window.location.hash = '#/workshop';
    closeMobileSidebar();
    fetchCards({ append: false });
  });

  document.getElementById('mobile-menu-btn')?.addEventListener('click', () => {
    document.getElementById('sidebar')?.classList.add('is-open');
    const bd = document.getElementById('sidebar-backdrop');
    if (bd) bd.hidden = false;
  });
  document.getElementById('sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);

  document.getElementById('btn-client-upload')?.addEventListener('click', () => {
    closeMobileSidebar();
    openClientUploadGuide();
  });
  document.getElementById('topbar-download-app')?.addEventListener('click', () => {
    window.location.hash = '#/about';
  });
  document.getElementById('btn-admin')?.addEventListener('click', () => {
    closeMobileSidebar();
    state.modal = { type: 'admin' };
    renderModal();
  });

  document.getElementById('btn-theme')?.addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
    html.dataset.theme = next;
    try { localStorage.setItem('printshelf_web_theme', next); } catch (_) {}
    const btn = document.getElementById('btn-theme');
    if (btn) btn.textContent = next === 'dark' ? '☀ 浅色' : '🌙 深色';
  });

  try {
    const savedTheme = localStorage.getItem('printshelf_web_theme');
    if (savedTheme === 'dark') {
      document.documentElement.dataset.theme = 'dark';
      const btn = document.getElementById('btn-theme');
      if (btn) btn.textContent = '☀ 浅色';
    }
  } catch (_) {}

  let searchTimer = null;
  document.getElementById('search-input')?.addEventListener('input', (e) => {
    state.keyword = e.target.value || '';
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => fetchCards({ append: false }), 240);
  });

  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;

    const navBtn = t.closest('[data-nav-page]');
    if (navBtn) {
      closeMobileSidebar();
      const p = navBtn.dataset.navPage;
      if (p === 'about') {
        window.location.hash = '#/about';
      } else {
        state.page = 'workshop';
        state.kind = navBtn.dataset.navKind || 'all';
        state.tag = '';
        if (window.location.hash !== '#/workshop') window.location.hash = '#/workshop';
        fetchCards({ append: false });
      }
      return;
    }

    if (t.closest('[data-goto-about]') || t.id === 'guide-go-download' || t.id === 'modal-go-dl') {
      state.modal = null;
      window.location.hash = '#/about';
      renderModal();
      return;
    }
    if (t.id === 'hero-upload') { openClientUploadGuide(); return; }
    if (t.id === 'btn-retry') { fetchCards({ append: false }); return; }
    if (t.id === 'btn-load-more') { fetchCards({ append: true }); return; }
    if (t.id === 'btn-reset-filters') {
      state.kind = 'all'; state.tag = ''; state.keyword = '';
      const inp = document.getElementById('search-input');
      if (inp) inp.value = '';
      fetchCards({ append: false });
      return;
    }

    const kindBtn = t.closest('[data-kind]');
    if (kindBtn) {
      state.kind = kindBtn.dataset.kind;
      state.tag = '';
      fetchCards({ append: false });
      return;
    }

    const tagBtn = t.closest('[data-tag]');
    if (tagBtn) {
      closeMobileSidebar();
      state.page = 'workshop';
      state.tag = tagBtn.dataset.tag || '';
      if (window.location.hash !== '#/workshop') window.location.hash = '#/workshop';
      fetchCards({ append: false });
      return;
    }

    const adminDel = t.closest('[data-admin-del]');
    if (adminDel) {
      e.stopPropagation();
      const card = state.items.find((c) => c.id === adminDel.dataset.adminDel);
      if (card) adminManageCard(card, 'delete');
      return;
    }

    const voteBtn = t.closest('[data-vote]');
    if (voteBtn) {
      e.stopPropagation();
      const card = state.items.find((c) => c.id === voteBtn.dataset.cid);
      if (card) voteCard(card, Number(voteBtn.dataset.vote));
      return;
    }

    const cardEl = t.closest('[data-open-card]');
    if (cardEl) {
      const card = state.items.find((c) => c.id === cardEl.dataset.openCard);
      if (card) {
        state.modal = { type: 'detail', card, launched: false };
        renderModal();
      }
      return;
    }

    if (t.dataset && t.dataset.closeBg === '1') { state.modal = null; renderModal(); return; }
    if (t.closest('[data-close-modal]')) { state.modal = null; renderModal(); return; }

    if (t.id === 'btn-open-in-app' && state.modal && state.modal.type === 'detail') {
      openClientDownloadCard(state.modal.card);
      return;
    }
    if (t.id === 'btn-copy-link' && state.modal && state.modal.type === 'detail') {
      const shareUrl = `${window.location.origin}${window.location.pathname}#/card/${encodeURIComponent(state.modal.card.id)}`;
      navigator.clipboard?.writeText(shareUrl)
        .then(() => showToast('已复制卡片分享链接', 'ok'))
        .catch(() => showToast('复制失败，请手动复制地址栏', 'err'));
      return;
    }
    const mVote = t.closest('[data-modal-vote]');
    if (mVote && state.modal && state.modal.type === 'detail') {
      voteCard(state.modal.card, Number(mVote.dataset.modalVote));
      return;
    }
    const mAdm = t.closest('[data-admin-act]');
    if (mAdm && state.modal && state.modal.type === 'detail') {
      adminManageCard(state.modal.card, mAdm.dataset.adminAct);
      return;
    }
    if (t.id === 'btn-admin-submit') {
      const inp = document.getElementById('admin-secret-input');
      if (inp && inp.value.trim()) verifyAdmin(inp.value.trim());
      return;
    }
    if (t.id === 'btn-admin-logout') {
      state.adminSecret = '';
      state.modal = null;
      renderAll();
      showToast('已退出管理员模式');
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'sort-select') {
      state.sort = e.target.value;
      fetchCards({ append: false });
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modal) {
      state.modal = null;
      renderModal();
    }
  });

  window.addEventListener('hashchange', syncFromHash);
}

initEvents();
syncFromHash();
