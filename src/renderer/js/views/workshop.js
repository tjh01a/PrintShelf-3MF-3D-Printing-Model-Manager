'use strict';
/**
 * 打印工坊（Workshop）视图：本地工坊 + 云端广场（Supabase 免费档）+ 三类卡片 + 样式编辑器。
 * 与设备中心（device-hub.js）采用同一全幅挂载机制（#main.workshop-mode），视觉与动效 100% 对齐主库。
 * 外壳与搜索框只挂载一次，筛选/翻页/弹窗均做局部 DOM 更新，保证搜索不掉焦点、卡片不闪烁。
 */
import { api, on, emitToast } from '../api.js';
import { escapeHtml, icon, fmtBytes as formatBytes } from '../utils.js';
import { state, setState } from '../state.js';
import { confirmDialog } from '../components/modal.js';
import { openMenu, closeMenu } from '../components/menu.js';
import { t as tr, localizeTree, onChange as onLangChange } from '../i18n.js';
import { attachWorkshopCardDrag } from '../components/workshop-card-drag.js';
import { cancelActiveCardDissolve } from '../components/workshop-shatter-fx.js';
import { openWorkshopTutorial, closeWorkshopTutorial, isWorkshopTutorialOpen } from '../components/workshop-tutorial.js';

const esc = (v) => escapeHtml(v == null ? '' : String(v));
const HEX = /^#[0-9a-fA-F]{6}$/;
const VOTES_STORAGE_KEY = 'printshelf-ws-votes';
const TUTORIAL_DONE_KEY = 'printshelf-ws-tut-done';
const CARD_SIZE_STORAGE_KEY = 'printshelf-ws-card-w';
const CARD_SIZE_MIN = 160;
const CARD_SIZE_MAX = 340;
const CARD_SIZE_DEFAULT = 220;
const PLAYER_ID_RE = /^[\u4e00-\u9fffA-Za-z0-9_-]{2,20}$/;

const FALLBACK_PRESET_TAGS = {
  preset: ['手办精细', '强韧结构', '高速省时', '无支撑', '树状支撑', '螺旋体填充', '防层纹', '多色省料', '0.2喷嘴', '0.4喷嘴', '拓竹A1', '拓竹P1/X1', '创想三维', '快造U1'],
  filament: ['PLA', 'PLA+', '哑光PLA', '丝绸Silk', 'PETG', 'ABS/ASA', 'TPU软料', '高性价比', '官方耗材', '国产平替', '不拉丝', '高速料'],
  benchmark: ['小船', '拉丝回抽', '温度塔', '悬垂桥接', '公差间隙', '首层调平', '流量校准', '支撑测试', '15分钟快测'],
};

function loadCardSize() {
  try {
    const n = Number(localStorage.getItem(CARD_SIZE_STORAGE_KEY));
    if (Number.isFinite(n) && n >= CARD_SIZE_MIN && n <= CARD_SIZE_MAX) return Math.round(n);
  } catch (_) {}
  return CARD_SIZE_DEFAULT;
}
function saveCardSize(n) {
  try { localStorage.setItem(CARD_SIZE_STORAGE_KEY, String(n)); } catch (_) {}
}
function applyCardSize(size) {
  const n = Math.max(CARD_SIZE_MIN, Math.min(CARD_SIZE_MAX, Math.round(Number(size) || CARD_SIZE_DEFAULT)));
  ws.cardSize = n;
  if (rootEl) {
    rootEl.style.setProperty('--ws-card-w', n + 'px');
    rootEl.classList.toggle('is-compact', n <= 190);
  }
  return n;
}

const ACCENTS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#ef4444', '#334155'];
const LAYOUT_OPTIONS = [
  { id: 'classic', label: '经典白卡' },
  { id: 'poster', label: '海报封面' },
  { id: 'spec', label: '参数仪表' },
  { id: 'compare', label: '效果对比' },
];
const KIND_LABELS = { filament: '耗材卡', preset: '参数卡', benchmark: '测试件' };

const PREVIEW_VALUE_LABELS = {
  gyroid: '螺旋体', grid: '网格', rectilinear: '直线', 'rectilinear-grid': '直线网格',
  rectilinear_interlaced: '直线交错', alignedrectilinear: '对齐直线', 'zig-zag': '之字形',
  triangles: '三角形', trihexagon: '三六边形', cubic: '立方体', adaptivecubic: '自适应立方体',
  supportcubic: '支撑立方体', lightning: '闪电', crosshatch: '交叉网格', honeycomb: '蜂窝',
  '3dhoneycomb': '3D 蜂窝', concentric: '同心圆', hilbertcurve: '希尔伯特曲线',
  archimedeanchords: '阿基米德弦', octagramspiral: '八角螺旋',
  monotonic: '单调线条', monotonicline: '单调线', monotoniczigzags: '单调之字形',
  aligned: '对齐', nearest: '最近', back: '背面', random: '随机', none: '关闭',
  contour: '轮廓', contour_and_hole: '轮廓和孔洞', all_walls: '所有墙',
  'inner wall/outer wall': '先内墙后外墙', 'outer wall/inner wall': '先外墙后内墙',
  'inner/outer/inner wall': '内/外/内墙',
  'normal(auto)': '普通(自动)', 'normal(manual)': '普通(手动)',
  'tree(auto)': '树状(自动)', 'tree(manual)': '树状(手动)',
  default: '默认', auto: '自动', organic: '有机树状', tree_slim: '纤细树状',
  tree_strong: '强力树状', tree_hybrid: '混合树状', snug: '紧贴',
  auto_brim: '自动裙边', no_brim: '无裙边', outer_only: '仅外裙边', inner_only: '仅内裙边',
  outer_and_inner: '内外裙边',
  no_ironing: '无熨烫', 'no ironing': '无熨烫', top: '所有顶面', topmost: '仅最高顶面',
  all_solid: '所有实心面', 'all solid': '所有实心面',
  'by layer': '按层打印', 'by object': '按对象打印', classic: '经典', arachne: 'Arachne (变线宽)',
};

let rootEl = null;
let dragCtrl = null;
let unsubEvents = [];
const pendingLocalDeletes = new Map(); // id -> { card }
let pendingDeleteFlushTimer = null;
let pendingReloadAfterDrag = false;
let backdropDownTarget = null;
let lastModalType = null;
let langUnsub = null;
let prevTitle = '';
let prevSub = '';
let reqSeq = 0;
let pickerReqSeq = 0;

function loadVotesMap() {
  try {
    const obj = JSON.parse(localStorage.getItem(VOTES_STORAGE_KEY) || '{}');
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch (_) {}
  return {};
}
function saveVotesMap(map) {
  try { localStorage.setItem(VOTES_STORAGE_KEY, JSON.stringify(map || {})); } catch (_) {}
}
function validatePlayerIdLocal(raw) {
  const id = String(raw == null ? '' : raw).trim();
  if (!id) return { ok: false, id: '', error: '请先输入你的工匠ID' };
  if (id.length < 2 || id.length > 20) return { ok: false, id, error: '长度需为 2~20 个字符' };
  if (!PLAYER_ID_RE.test(id)) return { ok: false, id, error: '仅支持中文、英文字母、数字、下划线(_)或短横线(-)' };
  return { ok: true, id, error: '' };
}
function hasPlayerId() {
  return validatePlayerIdLocal(ws.authorProfile && ws.authorProfile.nickname).ok;
}
const MAX_CARD_TAGS = 6;

function normalizeTagToken(raw) {
  return String(raw == null ? '' : raw)
    .trim()
    .replace(/^#+/, '')
    .replace(/[{}",\\]/g, '')
    .trim()
    .slice(0, 16);
}

/** 将输入文本（支持回车单个或粘贴逗号/顿号/换行多项）并入标签数组，最多 MAX_CARD_TAGS 个 */
function addTagTokens(list, rawText, { max = MAX_CARD_TAGS } = {}) {
  const out = Array.isArray(list) ? list.slice() : [];
  const parts = String(rawText == null ? '' : rawText).split(/[,，、;\n\r]+/);
  let added = 0;
  let hitLimit = false;
  for (const part of parts) {
    const tk = normalizeTagToken(part);
    if (!tk) continue;
    if (out.includes(tk)) continue;
    if (out.length >= max) { hitLimit = true; break; }
    out.push(tk);
    added++;
  }
  return { tags: out, added, hitLimit };
}

function dynamicTagsForBar() {
  const pool = ws.tab === 'cloud'
    ? ws.cloudItems
    : (ws.tab === 'mine' ? ws.mineItems : ws.items.filter((c) => !pendingLocalDeletes.has(String(c.id))));
  const kindFilter = ws.kind === 'all' ? '' : ws.kind;
  const counts = new Map();
  for (const c of (Array.isArray(pool) ? pool : [])) {
    if (!c) continue;
    if (kindFilter && c.kind !== kindFilter) continue;
    for (const raw of (Array.isArray(c.tags) ? c.tags : [])) {
      const tk = normalizeTagToken(raw);
      if (!tk) continue;
      counts.set(tk, (counts.get(tk) || 0) + 1);
    }
  }
  const community = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([tag, count]) => ({ tag, count }));
  const seen = new Set(community.map((x) => x.tag));
  if (ws.tag && !seen.has(ws.tag)) {
    community.unshift({ tag: ws.tag, count: 0 });
    seen.add(ws.tag);
  }
  const presets = tagsForKind(kindFilter)
    .filter((tg) => !seen.has(tg))
    .map((tag) => ({ tag, count: 0 }));
  return community.concat(presets).slice(0, 26);
}

function tagsForKind(kind) {
  const map = ws.presetTags || FALLBACK_PRESET_TAGS;
  if (kind && map[kind] && map[kind].length) return map[kind];
  return [
    ...(map.preset || []).slice(0, 6),
    ...(map.filament || []).slice(0, 5),
    ...(map.benchmark || []).slice(0, 3),
  ];
}

const ws = {
  tab: 'local',          // 'local' | 'mine' | 'cloud'
  kind: 'all',           // 'all' | 'filament' | 'preset' | 'benchmark'
  tag: '',
  keyword: '',
  sort: 'updated',
  items: [],
  mineItems: [],
  mineLoading: false,
  mineError: '',
  myCloudIds: new Set(),
  localCloudIds: new Set(),
  votes: loadVotesMap(),
  stats: { total: 0, filament: 0, preset: 0, benchmark: 0 },
  authorProfile: { nickname: '', deviceToken: '' },
  cloudStatus: { configured: false, usingDefault: false, provider: 'supabase', url: '', websiteUrl: 'https://printshelf-dn4.pages.dev' },
  cloudItems: [],
  cloudPage: 1,
  cloudHasMore: false,
  cloudLoading: false,
  cloudError: '',
  paramCatalog: [],
  testTypes: [],
  filamentTypes: [],
  presetTags: FALLBACK_PRESET_TAGS,
  adminSecret: '',       // 仅存在内存，关闭软件即清，绝不落盘
  cardSize: loadCardSize(),
  selectedIds: new Set(),
  lastSelectedId: null,
  busy: false,
  modal: null,           // { type: 'detail'|'edit'|'identity'|'publish'|'admin'|'cloud', ... }
  picker: null,          // { mode, card, title, subtitle, keyword, items, total, loading, openAfter }
};

function safeAccent(c) {
  return HEX.test(String(c || '')) ? String(c) : '#4f46e5';
}

function formatPreviewParamVal(key, rawValue) {
  const s = String(rawValue == null ? '' : rawValue).trim();
  if (!s) return '—';
  const cat = ws.paramCatalog.find((c) => c.key === key);
  if (cat && cat.bool) {
    if (s === '1' || s.toLowerCase() === 'true') return '开启';
    if (s === '0' || s.toLowerCase() === 'false') return '关闭';
  }
  if (key === 'timelapse_type') {
    if (s === '0') return '传统';
    if (s === '1') return '平滑';
  }
  const low = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PREVIEW_VALUE_LABELS, low)) return PREVIEW_VALUE_LABELS[low];
  if (cat && cat.unit && !s.endsWith(cat.unit) && !s.endsWith('%')) return s + ' ' + cat.unit;
  return s;
}

function optionsForParamKey(key) {
  const cat = ws.paramCatalog.find((c) => c.key === key);
  if (!cat) return null;
  if (Array.isArray(cat.options) && cat.options.length) return cat.options;
  if (cat.bool) return [{ value: '1', label: '开启' }, { value: '0', label: '关闭' }];
  return null;
}

function normOptMatch(v) {
  return String(v == null ? '' : v).trim().toLowerCase().replace(/_/g, ' ');
}

function renderDiffValueControl(param, idx) {
  const opts = optionsForParamKey(param.key);
  if (!opts) {
    return '<input type="text" class="ws-diff-val" data-diff-idx="' + idx + '" value="' + esc(param.value) + '">';
  }
  const curNorm = normOptMatch(param.value);
  let matched = false;
  const optHtml = opts.map((o) => {
    const isSel = !matched && normOptMatch(o.value) === curNorm;
    if (isSel) matched = true;
    return '<option value="' + esc(o.value) + '"' + (isSel ? ' selected' : '') + '>' + esc(o.label) + '</option>';
  }).join('');
  const extra = (!matched && String(param.value || '').trim())
    ? '<option value="' + esc(param.value) + '" selected>' + esc(formatPreviewParamVal(param.key, param.value)) + '</option>'
    : '';
  return '<select class="ws-diff-val" data-diff-idx="' + idx + '">' + extra + optHtml + '</select>';
}

function renderAddParamValControl(key) {
  const opts = optionsForParamKey(key);
  if (opts) {
    return '<select id="ws-add-param-val">' +
      opts.map((o) => '<option value="' + esc(o.value) + '">' + esc(o.label) + '</option>').join('') +
    '</select>';
  }
  const cat = ws.paramCatalog.find((c) => c.key === key);
  const ph = cat && cat.defaultValue ? ('修改后的值（默认 ' + cat.defaultValue + (cat.unit ? ' ' + cat.unit : '') + '）') : '修改后的值（如 0.12 / 15%）';
  return '<input type="text" id="ws-add-param-val" placeholder="' + esc(ph) + '">';
}

function imgSrc(card, field = 'image') {
  if (!card) return '';
  if (card.source === 'cloud' && !card[field]) {
    return field === 'compareImage' ? (card.compareUrl || '') : (card.coverUrl || '');
  }
  const f = card[field];
  return f ? 'shelf://workshop-img/' + encodeURIComponent(f) : '';
}

function placeholderSvg(card) {
  const accent = safeAccent(card && card.cardStyle && card.cardStyle.accent);
  const label = KIND_LABELS[card && card.kind] || '3MF';
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="' + accent + '" stop-opacity=".18"/>',
    '<stop offset="100%" stop-color="' + accent + '" stop-opacity=".04"/>',
    '</linearGradient></defs>',
    '<rect width="320" height="240" fill="url(#g)"/>',
    '<g fill="none" stroke="' + accent + '" stroke-opacity=".55" stroke-width="2.4" stroke-linejoin="round">',
    '<polygon points="160,64 206,90 160,116 114,90"/>',
    '<polygon points="114,90 160,116 160,166 114,140"/>',
    '<polygon points="206,90 160,116 160,166 206,140"/>',
    '</g>',
    '<text x="160" y="198" text-anchor="middle" font-family="sans-serif" font-size="13" font-weight="600" fill="' + accent + '">' + label + '</text>',
    '</svg>',
  ].join('');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function testTypeLabel(id) {
  const hit = ws.testTypes.find((t) => t.id === id);
  return hit ? hit.label : '标准测试件';
}

function pickedChipsForCard(card) {
  if (card.kind === 'filament') {
    const out = [];
    if (card.nozzleTemp) out.push({ k: '喷嘴', v: card.nozzleTemp + '℃' });
    if (card.bedTemp) out.push({ k: '热床', v: card.bedTemp + '℃' });
    if (card.flowRatio) out.push({ k: '流量', v: card.flowRatio });
    if (card.maxVolumetricSpeed) out.push({ k: '体积速', v: card.maxVolumetricSpeed });
    return out.slice(0, 4);
  }
  if (card.kind === 'preset') {
    const list = (Array.isArray(card.diffParams) ? card.diffParams : []).filter((p) => p && typeof p === 'object');
    const pinned = (card.cardStyle && Array.isArray(card.cardStyle.pinnedKeys) && card.cardStyle.pinnedKeys.length)
      ? card.cardStyle.pinnedKeys
      : list.slice(0, 4).map((p) => p.key);
    const picked = [];
    for (const key of pinned) {
      const hit = list.find((p) => p.key === key);
      if (hit) picked.push({ k: hit.label, v: hit.displayValue || formatPreviewParamVal(hit.key, hit.value) });
      if (picked.length >= 4) break;
    }
    if (!picked.length) {
      for (const p of list.slice(0, 4)) picked.push({ k: p.label, v: p.displayValue || formatPreviewParamVal(p.key, p.value) });
    }
    return picked;
  }
  const out = [{ k: '类型', v: testTypeLabel(card.testType) }];
  if (card.weightG) out.push({ k: '用料', v: card.weightG + ' g' });
  if (card.printTimeMin) out.push({ k: '耗时', v: card.printTimeMin + ' 分钟' });
  if (card.fileSize) out.push({ k: '体积', v: formatBytes(card.fileSize) });
  return out.slice(0, 4);
}

function coverFrameOf(style) {
  const s = (style && typeof style === 'object') ? style : {};
  const fit = s.coverFit === 'contain' ? 'contain' : 'cover';
  const sc = Number(s.coverScale);
  const scale = Number.isFinite(sc) ? Math.max(0.5, Math.min(3, Math.round(sc * 100) / 100)) : 1;
  const xRaw = Number(s.coverX);
  const x = Number.isFinite(xRaw) ? Math.max(-100, Math.min(100, Math.round(xRaw * 10) / 10)) : 0;
  const yRaw = Number(s.coverY);
  const y = Number.isFinite(yRaw) ? Math.max(-100, Math.min(100, Math.round(yRaw * 10) / 10)) : 0;
  return { fit, scale, x, y };
}

function coverTransformCss(frame) {
  return 'translate(' + frame.x + '%, ' + frame.y + '%) scale(' + frame.scale + ')';
}

function coverImgStyleAttr(style) {
  const f = coverFrameOf(style);
  if (f.fit === 'cover' && f.scale === 1 && f.x === 0 && f.y === 0) return '';
  return ' style="object-fit:' + f.fit + ';object-position:center center;transform:' + coverTransformCss(f) + ';transform-origin:center center"';
}

function syncLiveCoverDom(frame) {
  if (!rootEl) return;
  const img = rootEl.querySelector('#ws-live-preview .ws-media img');
  if (img) {
    img.style.objectFit = frame.fit;
    img.style.objectPosition = 'center center';
    img.style.transform = coverTransformCss(frame);
    img.style.transformOrigin = 'center center';
  }
  const slider = rootEl.querySelector('[data-cover-scale]');
  if (slider) slider.value = String(Math.round(frame.scale * 100));
  const val = rootEl.querySelector('#ws-cover-zoom-val');
  if (val) val.textContent = Math.round(frame.scale * 100) + '%';
  const xy = rootEl.querySelector('#ws-cover-xy');
  if (xy) xy.textContent = 'X ' + Math.round(frame.x) + '% · Y ' + Math.round(frame.y) + '%';
  rootEl.querySelectorAll('[data-ws-cover-fit]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.wsCoverFit === frame.fit);
  });
}

function resetCoverFrame(cardStyle, { resetFit = false } = {}) {
  if (!cardStyle || typeof cardStyle !== 'object') return;
  cardStyle.coverScale = 1;
  cardStyle.coverX = 0;
  cardStyle.coverY = 0;
  if (resetFit) cardStyle.coverFit = 'cover';
}

function renderCardHtml(card, { preview = false } = {}) {
  const style = (card && card.cardStyle && typeof card.cardStyle === 'object') ? card.cardStyle : {};
  const layout = style.layout || 'classic';
  const accent = safeAccent(style.accent);
  const cover = imgSrc(card, 'image') || placeholderSvg(card);
  const cmp = imgSrc(card, 'compareImage');
  const chips = pickedChipsForCard(card);
  const isCloud = ws.tab === 'cloud' && !preview;
  const isMineTab = ws.tab === 'mine' && !preview;
  const isRemote = isCloud || isMineTab;
  const cid = String(card.cloudId || card.id || '');
  const idStr = String(card.id || '');
  const selectable = !preview && (ws.tab === 'local' || ws.tab === 'mine');
  const selected = selectable && ws.selectedIds.has(idStr);
  const downloaded = isCloud && ws.localCloudIds.has(cid);
  const isMyCloud = isMineTab || (isCloud && (card.isMine || ws.myCloudIds.has(cid)));
  const myVote = isRemote ? Number(ws.votes[cid] || 0) : 0;
  const badgeHtml = style.badge
    ? '<span class="ws-badge' + (style.badgePos === 'tl' ? ' pos-tl' : '') + '">' + esc(style.badge) + '</span>'
    : (isMyCloud && isCloud ? '<span class="ws-badge ws-mine-badge">我的</span>' : '');
  const checkHtml = selectable
    ? '<button type="button" class="ws-card-check' + (selected ? ' checked' : '') + '" data-ws-check="' + esc(idStr) + '" aria-label="选择卡片" aria-pressed="' + (selected ? 'true' : 'false') + '" title="点击勾选多选（支持 Shift 连选）">' +
        icon('i-check') +
      '</button>'
    : '';

  const hasEditableCover = preview && !!(card && card.image);
  const coverStyleAttr = coverImgStyleAttr(style);
  let mediaInner = '<img src="' + esc(cover) + '" alt="' + esc(card.name || '') + '"' + coverStyleAttr + ' loading="lazy" draggable="false">';
  if (layout === 'compare' && cmp) {
    mediaInner = '<div class="ws-media-compare">' +
      '<div><img src="' + esc(cover) + '" alt="效果"' + coverStyleAttr + ' draggable="false"><span class="ws-compare-lbl">优化后</span></div>' +
      '<div><img src="' + esc(cmp) + '" alt="对比" draggable="false"><span class="ws-compare-lbl">默认对比</span></div>' +
      '</div>';
  }

  let posterOverlay = '';
  if (layout === 'poster') {
    const sub = card.kind === 'preset'
      ? (esc(card.basePreset || '0.20mm Standard') + ' · 改了 ' + (card.diffParams ? card.diffParams.length : 0) + ' 项')
      : (card.kind === 'filament' ? esc((card.brand || '') + ' · ' + (card.filamentType || '')) : esc(testTypeLabel(card.testType)));
    posterOverlay = '<div class="ws-poster-overlay"><div class="ws-poster-title">' + esc(card.name || '未命名卡片') + '</div><div class="ws-poster-sub">' + sub + '</div></div>';
  }

  let quickHtml = '';
  if (!preview) {
    if (isMineTab) {
      quickHtml = '<div class="ws-quick">' +
        '<button type="button" class="ws-qbtn" data-ws-act="open-web-card" data-id="' + esc(card.id) + '" title="在官网查看这张卡片">' + icon('i-globe') + '</button>' +
        '<button type="button" class="ws-qbtn q-del" data-ws-act="delete-own-cloud" data-id="' + esc(card.id) + '" title="从云端删除我上传的预设">' + icon('i-trash') + '</button>' +
        '</div>';
    } else if (isCloud) {
      quickHtml = '<div class="ws-quick">' +
        '<button type="button" class="ws-qbtn q-import" data-ws-act="download" data-id="' + esc(card.id) + '" title="' + (downloaded ? '已在本地工坊' : '下载保存到本地工坊') + '">' + icon(downloaded ? 'i-check' : 'i-download') + '</button>' +
        '<button type="button" class="ws-qbtn' + (myVote === 1 ? ' is-up' : '') + '" data-ws-act="vote-up" data-id="' + esc(card.id) + '" title="点赞">👍</button>' +
        '<button type="button" class="ws-qbtn' + (myVote === -1 ? ' is-down' : '') + '" data-ws-act="vote-down" data-id="' + esc(card.id) + '" title="点踩">👎</button>' +
        (isMyCloud ? '<button type="button" class="ws-qbtn q-del" data-ws-act="delete-own-cloud" data-id="' + esc(card.id) + '" title="删除我上传的预设">' + icon('i-trash') + '</button>' : '') +
        (ws.adminSecret ? '<button type="button" class="ws-qbtn q-del" data-ws-act="admin-delete" data-id="' + esc(card.id) + '" title="管理员删除此卡片">' + icon('i-trash') + '</button>' : '') +
        '</div>';
    } else {
      const extraBtn = card.kind === 'benchmark'
        ? '<button type="button" class="ws-qbtn q-primary" data-ws-act="open-slicer" data-id="' + esc(card.id) + '" title="用切片软件打开 3MF">' + icon('i-printer') + '</button>'
        : (card.kind === 'preset'
          ? '<button type="button" class="ws-qbtn q-import" data-ws-act="apply-to-3mf" data-id="' + esc(card.id) + '" title="将参数导入到 3MF 模型">' + icon('i-download') + '</button>' +
            '<button type="button" class="ws-qbtn" data-ws-act="export-json" data-id="' + esc(card.id) + '" title="导出切片软件工艺预设 JSON">' + icon('i-sliders') + '</button>'
          : '<button type="button" class="ws-qbtn q-import" data-ws-act="apply-filament-to-3mf" data-id="' + esc(card.id) + '" title="将耗材预设导入到 3MF 模型">' + icon('i-download') + '</button>' +
            '<button type="button" class="ws-qbtn" data-ws-act="to-filaments" data-id="' + esc(card.id) + '" title="一键导入耗材管理">' + icon('i-box') + '</button>');
      quickHtml = '<div class="ws-quick">' +
        extraBtn +
        '<button type="button" class="ws-qbtn" data-ws-act="edit" data-id="' + esc(card.id) + '" title="编辑与改样式">' + icon('i-edit') + '</button>' +
        '<button type="button" class="ws-qbtn" data-ws-act="publish" data-id="' + esc(card.id) + '" title="' + (card.cloudId ? '同步更新到云端广场' : '上传到云端广场') + '">' + icon('i-upload') + '</button>' +
        '<button type="button" class="ws-qbtn" data-ws-act="export-pkg" data-id="' + esc(card.id) + '" title="导出 .pscard 分享包">' + icon('i-copy') + '</button>' +
        '<button type="button" class="ws-qbtn q-del" data-ws-act="delete" data-id="' + esc(card.id) + '" title="删除">' + icon('i-trash') + '</button>' +
        '</div>';
    }
  }

  let subHtml = '';
  if (card.kind === 'filament') {
    const price = Number(card.pricePerKg) > 0 ? '¥' + Number(card.pricePerKg).toFixed(0) + '/kg' : '价格未填';
    subHtml = '<div class="ws-sub-row">' +
      '<span class="ws-dot" style="background:' + safeAccent(card.color) + '"></span>' +
      '<span>' + esc(card.filamentType || 'PLA') + '</span>' +
      (card.channelName ? '<span>· ' + esc(card.channelName) + '</span>' : '') +
      '<span class="ws-price">' + esc(price) + '</span></div>';
  } else if (card.kind === 'preset') {
    const nDiff = Array.isArray(card.diffParams) ? card.diffParams.length : 0;
    subHtml = '<div class="ws-sub-row">' +
      '<span>基于 ' + esc(card.basePreset || '0.20mm Standard') + '</span>' +
      '<span>· 改动 <b>' + nDiff + '</b> 项</span>' +
      (card.nozzleDiameter ? '<span>· ' + esc(card.nozzleDiameter) + 'mm</span>' : '') +
      '</div>';
  } else {
    subHtml = '<div class="ws-sub-row">' +
      '<span>' + esc(testTypeLabel(card.testType)) + '</span>' +
      (card.modelFileName ? '<span>· ' + esc(card.modelFileName) + '</span>' : '') +
      '</div>';
  }

  let paramsBlock = '';
  if (layout === 'spec' && chips.length) {
    paramsBlock = '<div class="ws-spec-grid">' + chips.map((c) =>
      '<div class="ws-spec-cell"><div class="ws-spec-k">' + esc(c.k) + '</div><div class="ws-spec-v">' + esc(c.v) + '</div></div>'
    ).join('') + '</div>';
  } else if (chips.length) {
    paramsBlock = '<div class="ws-chips">' + chips.map((c) =>
      '<span class="ws-chip">' + esc(c.k) + ' <b>' + esc(c.v) + '</b></span>'
    ).join('') + '</div>';
  }

  const cardTags = Array.isArray(card.tags) ? card.tags.slice(0, MAX_CARD_TAGS) : [];
  const tagsRow = cardTags.length
    ? '<div class="ws-card-tags">' + cardTags.map((tg) => '<span class="ws-card-tag">#' + esc(tg) + '</span>').join('') + '</div>'
    : '';

  const footRight = isRemote
    ? '<span class="ws-stats">' +
        (downloaded ? '<span class="ws-dl-done">✓</span>' : '') +
        '<span>👍 ' + (card.likes || 0) + '</span>' +
        '<span>👎 ' + (card.dislikes || 0) + '</span>' +
        '<span>↓ ' + (card.downloads || 0) + '</span>' +
      '</span>'
    : '<span class="ws-stats">' + (card.cloudId ? '<span>☁ 已上传</span>' : (card.source === 'cloud' ? '<span>来自云端</span>' : '<span>本地</span>')) + '</span>';

  return '<article class="ws-card layout-' + esc(layout) + (selected ? ' is-selected' : '') + '" style="--ws-accent:' + accent + '"' +
    ' draggable="false"' +
    (preview ? '' : ' data-ws-card="' + esc(card.id) + '"') + '>' +
    '<div class="ws-media' + (hasEditableCover ? ' is-cover-editable' : '') + '">' +
      '<span class="ws-kind-pill">' + esc(KIND_LABELS[card.kind] || '卡片') + '</span>' +
      badgeHtml +
      checkHtml +
      mediaInner +
      posterOverlay +
      quickHtml +
    '</div>' +
    '<div class="ws-info">' +
      (layout === 'poster' ? '' : '<div class="ws-name" title="' + esc(card.name || '') + '">' + esc(card.name || '未命名卡片') + '</div>') +
      subHtml +
      paramsBlock +
      tagsRow +
      '<div class="ws-foot"><span class="ws-author">' + esc(card.author || '本地工匠') + '</span>' + footRight + '</div>' +
    '</div>' +
  '</article>';
}

function renderEmpty() {
  if (ws.tab === 'mine') {
    if (!ws.cloudStatus.configured) {
      return '<div class="ws-empty"><div class="ws-empty-ico">' + icon('i-upload') + '</div>' +
        '<h3>云端打印工坊尚未配置</h3><p>配置云端地址后，这里会展示你在本机上传到打印工坊的全部预设卡片。</p></div>';
    }
    if (ws.mineLoading) {
      return '<div class="ws-empty"><p>正在读取你上传的云端卡片…</p></div>';
    }
    if (ws.mineError) {
      return '<div class="ws-empty"><h3>加载我的上传失败</h3><p>' + esc(ws.mineError) + '</p>' +
        '<div class="ws-empty-actions"><button type="button" class="ws-btn ws-btn-primary" data-ws-open="mine-reload">重试</button></div></div>';
    }
    return '<div class="ws-empty"><div class="ws-empty-ico">' + icon('i-upload') + '</div>' +
      '<h3>你还没有上传过云端预设</h3>' +
      '<p>切回「我的工坊」，<b>长按任意卡片拖到屏幕上方</b>即可炫酷打出并上传到打印工坊！上传后的卡片会集中在这里管理，可随时从云端删除。</p>' +
      '<div class="ws-empty-actions"><button type="button" class="ws-btn ws-btn-primary" data-ws-tab="local">去我的工坊上传</button></div></div>';
  }
  if (ws.tab === 'cloud') {
    if (!ws.cloudStatus.configured) {
      return '<div class="ws-empty">' +
        '<div class="ws-empty-ico">' + icon('i-globe') + '</div>' +
        '<h3>官方云端打印工坊即将上线</h3>' +
        '<p>开发者完成官方云端地址绑定后，所有工匠无需任何配置、只需填写自己的 <b>工匠ID</b> 即可直接上传和下载社区卡片。<br>现在你仍可在「我的工坊」创建本地卡片，或通过 <b>.pscard.zip</b> 分享包与群友互传。</p>' +
        '<div class="ws-empty-actions">' +
          '<button type="button" class="ws-btn ws-btn-primary" data-ws-open="identity">' + icon('i-tag') + '<span>先设置我的工匠ID</span></button>' +
          '<button type="button" class="ws-btn" data-ws-open="import-pkg">' + icon('i-folder-open') + '<span>离线导入 .pscard 分享包</span></button>' +
          '<button type="button" class="ws-btn" data-ws-open="cloud-cfg" title="仅开发者自建/测试节点用">' + icon('i-settings') + '<span>开发者节点配置</span></button>' +
        '</div></div>';
    }
    if (ws.cloudLoading && !ws.cloudItems.length) {
      return '<div class="ws-empty"><p>正在加载云端广场卡片…</p></div>';
    }
    if (ws.cloudError) {
      return '<div class="ws-empty"><h3>云端广场连接失败</h3><p>' + esc(ws.cloudError) + '</p>' +
        '<div class="ws-empty-actions"><button type="button" class="ws-btn ws-btn-primary" data-ws-open="cloud-reload">重试</button></div></div>';
    }
    return '<div class="ws-empty"><div class="ws-empty-ico">' + icon('i-sparkle') + '</div>' +
      '<h3>云端广场还没有符合条件的卡片</h3><p>切回「我的工坊」创建你的第一张耗材卡 / 参数卡 / 测试件卡并上传分享吧。</p></div>';
  }
  return '<div class="ws-empty">' +
    '<div class="ws-empty-ico">' + icon('i-sparkle') + '</div>' +
    '<h3>我的打印工坊还是空的</h3>' +
    '<p>你可以创建 <b>耗材卡</b>（记温度/流量/渠道）、从 <b>3MF 一键提取改动参数</b> 封装成可改样式的 <b>参数卡</b>，或导入常用 <b>标准测试件 3MF</b>（小船、拉丝塔等）。</p>' +
    '<div class="ws-empty-actions">' +
      '<button type="button" class="ws-btn ws-btn-primary" data-ws-create="preset">' + icon('i-sliders') + '<span>从 3MF 提取参数卡</span></button>' +
      '<button type="button" class="ws-btn" data-ws-create="filament">' + icon('i-box') + '<span>新建耗材卡</span></button>' +
      '<button type="button" class="ws-btn" data-ws-create="benchmark">' + icon('i-cube') + '<span>导入测试件 3MF</span></button>' +
    '</div></div>';
}

/* ==================== 外壳一次性构建 + 局部增量更新 ==================== */

function ensureShell() {
  if (!rootEl || rootEl.querySelector('#ws-body')) return;
  rootEl.innerHTML =
    '<div class="ws-head">' +
      '<div class="ws-head-left">' +
        '<div class="ws-title-wrap">' + icon('i-sparkle') + '<h1 id="ws-h1">' + tr('打印工坊') + '</h1></div>' +
        '<div class="ws-seg">' +
          '<button type="button" class="ws-seg-btn active" data-ws-tab="local">我的工坊<span class="ws-seg-count" id="ws-local-total">0</span></button>' +
          '<button type="button" class="ws-seg-btn" data-ws-tab="mine">我的上传<span class="ws-seg-count" id="ws-mine-total">0</span></button>' +
          '<button type="button" class="ws-seg-btn" data-ws-tab="cloud"><span class="ws-cloud-dot" id="ws-cloud-dot"></span>云端广场</button>' +
        '</div>' +
      '</div>' +
      '<div class="ws-head-right">' +
        '<button type="button" class="ws-btn ws-id-btn" id="ws-id-btn" data-ws-open="identity" title="工匠ID（通行证），填写后即可上传和下载云端卡片"></button>' +
        '<button type="button" class="ws-btn" data-ws-open="tutorial" title="重温打印工坊 3 步交互式新手引导">' + icon('i-sparkle') + '<span>新手引导</span></button>' +
        '<button type="button" class="ws-btn" data-ws-open="website" title="在浏览器打开 PrintShelf 打印工坊官网">' + icon('i-globe') + '<span>官网广场</span></button>' +
        '<button type="button" class="ws-btn" id="ws-admin-btn" data-ws-open="admin" hidden title="开发者管理员删卡模式">🛡 管理</button>' +
        '<button type="button" class="ws-btn" data-ws-open="import-pkg">' + icon('i-folder-open') + '<span>导入分享包</span></button>' +
        '<button type="button" class="ws-btn ws-btn-primary" id="ws-btn-create" data-ws-create="preset">' + icon('i-plus') + '<span>创建卡片</span></button>' +
      '</div>' +
    '</div>' +
    '<div class="ws-toolbar">' +
      '<div class="ws-tabs" id="ws-tabs"></div>' +
      '<div class="ws-filters">' +
        '<input type="search" class="ws-search" id="ws-search" placeholder="搜索名称、耗材、修改参数（如螺旋体/支撑）…">' +
        '<select class="ws-select" id="ws-sort"></select>' +
        '<label class="size-slider-wrap ws-size-slider" title="缩略图大小">' +
          icon('i-image') +
          '<input id="ws-size-slider" type="range" min="' + CARD_SIZE_MIN + '" max="' + CARD_SIZE_MAX + '" step="10" value="' + ws.cardSize + '" aria-label="缩略图大小">' +
        '</label>' +
        '<button type="button" class="ws-btn ws-select-all-btn" id="ws-select-all" data-ws-batch="toggle-all" title="全选 / 取消全选当前卡片（Ctrl+A）">全选</button>' +
      '</div>' +
    '</div>' +
    '<div class="ws-tag-bar" id="ws-tag-bar"></div>' +
    '<div class="ws-body" id="ws-body"></div>' +
    '<div class="ws-batch-bar" id="ws-batch-bar" hidden></div>' +
    '<div id="ws-modal-host"></div>' +
    '<div id="ws-picker-host"></div>';
  applyCardSize(ws.cardSize);
  localizeTree(rootEl, '.ws-name, .ws-author');
}

function effectiveLocalStats() {
  const out = {
    total: Number(ws.stats.total) || 0,
    filament: Number(ws.stats.filament) || 0,
    preset: Number(ws.stats.preset) || 0,
    benchmark: Number(ws.stats.benchmark) || 0,
  };
  for (const entry of pendingLocalDeletes.values()) {
    const k = entry && entry.card && entry.card.kind;
    out.total = Math.max(0, out.total - 1);
    if (k && Object.prototype.hasOwnProperty.call(out, k)) {
      out[k] = Math.max(0, out[k] - 1);
    }
  }
  return out;
}

function renderShellControls() {
  if (!rootEl) return;
  ensureShell();
  const h1 = rootEl.querySelector('#ws-h1');
  if (h1) h1.textContent = tr('打印工坊');

  const st = effectiveLocalStats();
  const totalEl = rootEl.querySelector('#ws-local-total');
  if (totalEl) totalEl.textContent = String(st.total || 0);
  const mineTotalEl = rootEl.querySelector('#ws-mine-total');
  if (mineTotalEl) mineTotalEl.textContent = String(ws.myCloudIds.size || 0);
  const dot = rootEl.querySelector('#ws-cloud-dot');
  if (dot) dot.classList.toggle('is-on', !!ws.cloudStatus.configured);

  rootEl.querySelectorAll('[data-ws-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.wsTab === ws.tab);
  });

  const createBtn = rootEl.querySelector('#ws-btn-create');
  if (createBtn) createBtn.dataset.wsCreate = ws.kind === 'all' ? 'preset' : ws.kind;

  const idBtn = rootEl.querySelector('#ws-id-btn');
  if (idBtn) {
    const ok = hasPlayerId();
    idBtn.classList.toggle('is-unset', !ok);
    idBtn.innerHTML = '<span class="ws-id-dot"></span><span>' + (ok ? ('工匠ID：' + esc(ws.authorProfile.nickname)) : '设置工匠ID') + '</span>';
  }
  const admBtn = rootEl.querySelector('#ws-admin-btn');
  if (admBtn) {
    admBtn.hidden = !(ws.tab === 'cloud' && ws.cloudStatus.configured);
    admBtn.classList.toggle('is-admin-on', !!ws.adminSecret);
    admBtn.textContent = ws.adminSecret ? '🛡 管理中' : '🛡 管理';
  }

  const tagBar = rootEl.querySelector('#ws-tag-bar');
  if (tagBar) {
    const list = dynamicTagsForBar();
    tagBar.innerHTML =
      '<span class="ws-tag-bar-lbl">热门 TAG：</span>' +
      '<button type="button" class="ws-tag-pill' + (!ws.tag ? ' active' : '') + '" data-ws-filter-tag="">全部</button>' +
      list.map(({ tag: tg, count }) =>
        '<button type="button" class="ws-tag-pill' + (count > 0 ? ' is-used' : '') + (ws.tag === tg ? ' active' : '') + '" data-ws-filter-tag="' + esc(tg) + '">#' + esc(tg) + (count > 0 ? '<span class="ws-tag-pill-n">' + count + '</span>' : '') + '</button>'
      ).join('');
  }

  const tabsEl = rootEl.querySelector('#ws-tabs');
  if (tabsEl) {
    const tabBtn = (k, label, n) =>
      '<button type="button" class="ws-tab' + (ws.kind === k ? ' active' : '') + '" data-ws-kind="' + k + '">' +
      '<span>' + tr(label) + '</span>' + (n != null ? '<span class="ws-tab-n">' + n + '</span>' : '') + '</button>';
    tabsEl.innerHTML =
      tabBtn('all', '全部', ws.tab === 'local' ? st.total : null) +
      tabBtn('filament', '耗材卡', ws.tab === 'local' ? st.filament : null) +
      tabBtn('preset', '参数卡', ws.tab === 'local' ? st.preset : null) +
      tabBtn('benchmark', '标准测试件', ws.tab === 'local' ? st.benchmark : null);
  }

  const sortEl = rootEl.querySelector('#ws-sort');
  if (sortEl) {
    const wantMode = (ws.tab === 'cloud' || ws.tab === 'mine') ? 'cloud' : 'local';
    if (sortEl.dataset.mode !== wantMode) {
      sortEl.dataset.mode = wantMode;
      sortEl.innerHTML = wantMode === 'cloud'
        ? '<option value="latest">最新发布</option><option value="downloads">最多下载</option><option value="likes">最多点赞</option>'
        : '<option value="updated">最近更新</option><option value="name">名称排序</option><option value="price">价格从低到高</option>';
    }
    sortEl.value = ws.sort;
  }
}

function filteredMineItems() {
  let list = Array.isArray(ws.mineItems) ? ws.mineItems.slice() : [];
  if (ws.kind && ws.kind !== 'all') list = list.filter((c) => c.kind === ws.kind);
  if (ws.tag) list = list.filter((c) => Array.isArray(c.tags) && c.tags.includes(ws.tag));
  if (ws.keyword && ws.keyword.trim()) {
    const kw = ws.keyword.trim().toLowerCase();
    list = list.filter((c) => JSON.stringify(c).toLowerCase().includes(kw));
  }
  if (ws.sort === 'downloads') list.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
  else if (ws.sort === 'likes') list.sort((a, b) => (b.likes || 0) - (a.likes || 0));
  else list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

function canSelectTab() {
  return ws.tab === 'local' || ws.tab === 'mine';
}

function currentVisibleList() {
  if (ws.tab === 'cloud') return ws.cloudItems;
  if (ws.tab === 'mine') return filteredMineItems();
  return ws.items.filter((c) => !pendingLocalDeletes.has(String(c.id)));
}

function clearSelection() {
  if (!ws.selectedIds.size && !ws.lastSelectedId) return;
  ws.selectedIds.clear();
  ws.lastSelectedId = null;
  syncSelectionUi();
}

function pruneSelection() {
  if (!canSelectTab()) {
    ws.selectedIds.clear();
    ws.lastSelectedId = null;
    return;
  }
  const valid = new Set(currentVisibleList().map((c) => String(c.id)));
  for (const id of Array.from(ws.selectedIds)) {
    if (!valid.has(id)) ws.selectedIds.delete(id);
  }
  if (ws.lastSelectedId && !valid.has(ws.lastSelectedId)) ws.lastSelectedId = null;
}

function syncSelectionUi() {
  if (!rootEl) return;
  pruneSelection();
  const selectable = canSelectTab();
  const visible = selectable ? currentVisibleList() : [];
  const count = ws.selectedIds.size;
  const allSelected = selectable && visible.length > 0 && count === visible.length;

  rootEl.classList.toggle('is-selecting', selectable && count > 0);
  rootEl.querySelectorAll('.ws-card[data-ws-card]').forEach((el) => {
    const onSel = selectable && ws.selectedIds.has(String(el.dataset.wsCard));
    el.classList.toggle('is-selected', onSel);
    const chk = el.querySelector('.ws-card-check');
    if (chk) {
      chk.classList.toggle('checked', onSel);
      chk.setAttribute('aria-pressed', onSel ? 'true' : 'false');
    }
  });

  const selAllBtn = rootEl.querySelector('#ws-select-all');
  if (selAllBtn) {
    selAllBtn.hidden = !selectable || visible.length === 0;
    selAllBtn.classList.toggle('is-active', allSelected);
    selAllBtn.textContent = allSelected ? '取消全选' : '全选';
  }

  const bar = rootEl.querySelector('#ws-batch-bar');
  if (!bar) return;
  if (!selectable || count === 0) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const delLabel = ws.tab === 'mine' ? '批量从云端删除' : '批量删除';
  bar.hidden = false;
  bar.innerHTML =
    '<span class="ws-batch-count">已选 <b>' + count + '</b> 张卡片</span>' +
    '<span class="ws-batch-sep"></span>' +
    '<button type="button" class="ws-batch-btn" data-ws-batch="toggle-all">' + (allSelected ? '取消全选' : '全选当前 (' + visible.length + ')') + '</button>' +
    '<button type="button" class="ws-batch-btn is-danger" data-ws-batch="delete">' + icon('i-trash') + '<span>' + delLabel + '</span></button>' +
    '<button type="button" class="ws-batch-close" data-ws-batch="clear" title="取消选择 (Esc)">' + icon('i-close') + '</button>';
  localizeTree(bar);
}

function toggleCardSelection(id, { shiftKey = false } = {}) {
  if (!canSelectTab()) return;
  const sid = String(id);
  const visible = currentVisibleList();
  if (shiftKey && ws.lastSelectedId) {
    const idxA = visible.findIndex((c) => String(c.id) === String(ws.lastSelectedId));
    const idxB = visible.findIndex((c) => String(c.id) === sid);
    if (idxA >= 0 && idxB >= 0) {
      const lo = Math.min(idxA, idxB);
      const hi = Math.max(idxA, idxB);
      for (let i = lo; i <= hi; i++) ws.selectedIds.add(String(visible[i].id));
      ws.lastSelectedId = sid;
      syncSelectionUi();
      return;
    }
  }
  if (ws.selectedIds.has(sid)) ws.selectedIds.delete(sid);
  else ws.selectedIds.add(sid);
  ws.lastSelectedId = sid;
  syncSelectionUi();
}

function renderBody() {
  if (!rootEl) return;
  ensureShell();
  const body = rootEl.querySelector('#ws-body');
  if (!body) return;
  const list = currentVisibleList();
  if (!list.length) {
    body.innerHTML = renderEmpty();
  } else {
    const moreHtml = (ws.tab === 'cloud' && ws.cloudHasMore)
      ? '<div class="ws-load-more"><button type="button" class="ws-btn" data-ws-open="cloud-more"' + (ws.cloudLoading ? ' disabled' : '') + '>' +
          (ws.cloudLoading ? '正在加载更多…' : '加载更多云端卡片') + '</button></div>'
      : '';
    body.innerHTML = '<div class="ws-grid">' + list.map((c) => renderCardHtml(c)).join('') + '</div>' + moreHtml;
  }
  localizeTree(body, '.ws-name, .ws-author, .ws-chip, .ws-spec-v');
  syncSelectionUi();
}

/**
 * 局部移除卡片并做 60fps FLIP 平滑补位（绝不整页重建 innerHTML，零闪图、零跳位、不打断连续抓下一张卡）。
 */
function removeCardsWithFlip(ids) {
  if (!rootEl || !ids || !ids.length) { renderBody(); return; }
  const grid = rootEl.querySelector('#ws-body .ws-grid');
  if (!grid) { renderBody(); return; }
  const idSet = new Set(ids.map((x) => String(x)));
  const remaining = currentVisibleList();
  if (!remaining.length) { renderBody(); return; }

  const motion = document.documentElement.dataset.motionEffective;
  const animateFlip = motion !== 'off';
  const beforeRects = new Map();
  if (animateFlip) {
    grid.querySelectorAll('.ws-card[data-ws-card]').forEach((el) => {
      const k = String(el.dataset.wsCard);
      if (!idSet.has(k)) beforeRects.set(k, el.getBoundingClientRect());
    });
  }

  let removedAny = false;
  grid.querySelectorAll('.ws-card[data-ws-card]').forEach((el) => {
    if (idSet.has(String(el.dataset.wsCard))) {
      el.remove();
      removedAny = true;
    }
  });
  if (!removedAny) { renderBody(); return; }

  if (animateFlip && beforeRects.size) {
    const moved = [];
    grid.querySelectorAll('.ws-card[data-ws-card]').forEach((el) => {
      const prev = beforeRects.get(String(el.dataset.wsCard));
      if (!prev) return;
      const next = el.getBoundingClientRect();
      const dx = Math.round(prev.left - next.left);
      const dy = Math.round(prev.top - next.top);
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
        el.style.transition = 'none';
        el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        moved.push(el);
      }
    });
    if (moved.length) {
      void grid.offsetWidth;
      const dur = motion === 'reduced' ? 140 : 220;
      const cleanup = (el) => {
        el.style.transition = '';
        el.style.transform = '';
      };
      for (const el of moved) {
        el.style.transition = `transform ${dur}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        el.style.transform = '';
        const onEnd = (ev) => {
          if (ev.target === el && ev.propertyName === 'transform') {
            el.removeEventListener('transitionend', onEnd);
            cleanup(el);
          }
        };
        el.addEventListener('transitionend', onEnd);
        setTimeout(() => { el.removeEventListener('transitionend', onEnd); cleanup(el); }, dur + 60);
      }
    }
  }
  syncSelectionUi();
}

function renderModal() {
  if (!rootEl) return;
  ensureShell();
  const host = rootEl.querySelector('#ws-modal-host');
  if (!host) return;
  const nextType = ws.modal ? ws.modal.type : null;
  const prevBody = host.querySelector('.ws-modal-body');
  const keepScrollTop = (prevBody && nextType && nextType === lastModalType) ? prevBody.scrollTop : 0;
  lastModalType = nextType;
  host.innerHTML = renderModalHtml();
  if (ws.modal) {
    localizeTree(host, '.ws-name, .ws-author, .ws-chip, .ws-param-row .v, .ws-note-box');
    const nextBody = host.querySelector('.ws-modal-body');
    if (nextBody && keepScrollTop > 0) nextBody.scrollTop = keepScrollTop;
  }
}

/* ==================== 弹窗：详情 / 创建编辑（含样式工坊）/ 云端设置 ==================== */

function renderModalHtml() {
  if (!ws.modal) return '';
  if (ws.modal.type === 'detail') return renderDetailModal(ws.modal.card, ws.modal.isCloud);
  if (ws.modal.type === 'edit') return renderEditorModal(ws.modal.draft, ws.modal.isEdit);
  if (ws.modal.type === 'identity') return renderIdentityModal(ws.modal);
  if (ws.modal.type === 'publish') return renderPublishModal(ws.modal);
  if (ws.modal.type === 'admin') return renderAdminModal();
  if (ws.modal.type === 'cloud') return renderCloudModal(ws.modal.cfg);
  return '';
}

function renderIdentityModal(m) {
  const cur = (m && m.draftId != null) ? m.draftId : (ws.authorProfile.nickname || '');
  const purpose = (m && m.reason) || '设置你的工匠ID 后，即可在打印工坊上传与下载云端卡片。随时可修改，不影响你已上传卡片的归属与删除权限。';
  return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal is-narrow">' +
    '<div class="ws-modal-head"><h2>🪪 设置你的工匠ID（通行证）</h2>' +
      '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
    '<div class="ws-modal-body"><div class="ws-form">' +
      '<div class="ws-id-banner">' + esc(purpose) + '<br><b>ID 规则：</b>支持 <b>中文、英文字母、数字</b>、下划线(_)或短横线(-)，长度 2~20 位，与本机唯一凭证绑定，改名不影响历史上传。</div>' +
      '<div class="ws-field"><label>你的工匠ID *</label>' +
        '<input type="text" id="ws-id-input" maxlength="20" value="' + esc(cur) + '" placeholder="例如：大明3D / PrintMaster_01 / 胶佬小王">' +
        '<div class="ws-id-err" id="ws-id-err">' + esc((m && m.error) || '') + '</div>' +
      '</div>' +
    '</div></div>' +
    '<div class="ws-modal-foot">' +
      '<span style="font-size:11.5px;color:var(--text-dim)">无需注册密码，填好 ID 即刻生效</span>' +
      '<div style="display:flex;gap:8px">' +
        '<button type="button" class="ws-btn" data-ws-close="1">取消</button>' +
        '<button type="button" class="ws-btn ws-btn-primary" data-ws-id-act="save"' + (ws.busy ? ' disabled' : '') + '>保存并继续</button>' +
      '</div>' +
    '</div>' +
  '</div></div>';
}

function renderPublishModal(m) {
  const card = m.card;
  const cover = imgSrc(card, 'image') || placeholderSvg(card);
  const selected = new Set(Array.isArray(m.tags) ? m.tags : []);
  const presets = tagsForKind(card.kind);
  const needId = !hasPlayerId();
  const curId = m.draftId != null ? m.draftId : (ws.authorProfile.nickname || '');
  return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal is-narrow">' +
    '<div class="ws-modal-head"><h2>☁ ' + (card.cloudId ? '同步更新到打印工坊' : '发布卡片到打印工坊') + '</h2>' +
      '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
    '<div class="ws-modal-body"><div class="ws-form">' +
      '<div class="ws-pub-card-mini">' +
        '<img src="' + esc(cover) + '" alt="">' +
        '<div style="min-width:0;flex:1">' +
          '<div style="font-weight:600;font-size:13.5px">' + esc(card.name) + '</div>' +
          '<div style="font-size:11.5px;color:var(--text-dim);margin-top:2px">' + esc(KIND_LABELS[card.kind] || '') + ' · ' + (card.kind === 'preset' ? ('改动 ' + ((card.diffParams || []).length) + ' 项参数') : (card.filamentType || testTypeLabel(card.testType))) + '</div>' +
        '</div>' +
      '</div>' +
      (needId
        ? '<div class="ws-field"><label>首次上传请给自己起一个工匠ID *（中文 / 英文 / 数字，2~20 位）</label>' +
            '<input type="text" id="ws-pub-id-input" maxlength="20" value="' + esc(curId) + '" placeholder="例如：手办狂魔 / A1工匠_99">' +
          '</div>'
        : '<div class="ws-id-banner" style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
            '<span>🪪 发布者工匠ID：<b>' + esc(ws.authorProfile.nickname) + '</b></span>' +
            '<button type="button" class="ws-btn ws-btn-sm" data-ws-open="identity">修改 ID</button>' +
          '</div>') +
      '<div class="ws-field">' +
        '<label>选择 TAG 标签 *（已选 ' + selected.size + '/' + MAX_CARD_TAGS + '，输入文字按回车生成标签，上传后将同步到官网共创标签栏）</label>' +
        '<div class="ws-tag-input-box" data-ws-tag-box="pub">' +
          Array.from(selected).map((tg) =>
            '<span class="ws-tag-chip">#' + esc(tg) + '<button type="button" class="ws-tag-chip-x" data-ws-pub-tag="' + esc(tg) + '" aria-label="移除标签">×</button></span>'
          ).join('') +
          (selected.size < MAX_CARD_TAGS
            ? '<input type="text" id="ws-pub-custom-tag" class="ws-tag-inline-input" maxlength="16" placeholder="' + (selected.size ? '继续输入按回车添加…' : '输入自定义 TAG 按回车生成…') + '">'
            : '<span class="ws-tag-limit-tip">已达 ' + MAX_CARD_TAGS + ' 个上限</span>') +
        '</div>' +
        '<div class="ws-tag-picker" style="margin-top:6px">' +
          presets.map((tg) =>
            '<button type="button" class="ws-tag-pick' + (selected.has(tg) ? ' is-on' : '') + '" data-ws-pub-tag="' + esc(tg) + '">#' + esc(tg) + '</button>'
          ).join('') +
        '</div>' +
      '</div>' +
      '<div class="ws-pub-sec-tip">🛡 安全说明：封面图将自动压缩至 ≤ 950KB；仅允许图片与合规 3MF，自动拦截异常可执行文件；发布后将同步展示在 PrintShelf 打印工坊官网。</div>' +
    '</div></div>' +
    '<div class="ws-modal-foot">' +
      '<span style="font-size:11.5px;color:var(--text-dim)">无需配置网址，填好 ID 即可上传</span>' +
      '<div style="display:flex;gap:8px">' +
        '<button type="button" class="ws-btn" data-ws-close="1">取消</button>' +
        '<button type="button" class="ws-btn ws-btn-primary" data-ws-pub-act="confirm"' + (ws.busy ? ' disabled' : '') + '>' + (card.cloudId ? '确认同步更新' : '立即发布') + '</button>' +
      '</div>' +
    '</div>' +
  '</div></div>';
}

function renderAdminModal() {
  if (ws.adminSecret) {
    return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal is-narrow">' +
      '<div class="ws-modal-head"><h2>🛡 开发者管理员模式（已解锁）</h2>' +
        '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
      '<div class="ws-modal-body"><div class="ws-id-banner">管理员模式已激活（仅保留在当前内存，关闭客户端即清除）。现在你可以在云端广场卡片与详情页直接点击「下架」或「彻底删除」。</div></div>' +
      '<div class="ws-modal-foot"><span></span><div style="display:flex;gap:8px">' +
        '<button type="button" class="ws-btn ws-btn-danger" data-ws-admin-act="lock">退出管理员模式</button>' +
        '<button type="button" class="ws-btn ws-btn-primary" data-ws-close="1">完成</button>' +
      '</div></div>' +
    '</div></div>';
  }
  return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal is-narrow">' +
    '<div class="ws-modal-head"><h2>🛡 开发者管理员验证</h2>' +
      '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
    '<div class="ws-modal-body"><div class="ws-form">' +
      '<div class="ws-id-banner">仅开发者输入你在 Supabase 设置的私密口令，用于审核与删除违规卡片。口令不会保存在本地或代码仓库中。</div>' +
      '<div class="ws-field"><label>管理员口令</label><input type="password" id="ws-admin-secret" placeholder="输入你的管理员私密口令"></div>' +
    '</div></div>' +
    '<div class="ws-modal-foot"><span></span><div style="display:flex;gap:8px">' +
      '<button type="button" class="ws-btn" data-ws-close="1">取消</button>' +
      '<button type="button" class="ws-btn ws-btn-primary" data-ws-admin-act="verify"' + (ws.busy ? ' disabled' : '') + '>验证解锁</button>' +
    '</div></div>' +
  '</div></div>';
}

function renderDetailModal(card, isCloud) {
  const cover = imgSrc(card, 'image') || placeholderSvg(card);
  const cmp = imgSrc(card, 'compareImage');
  const style = card.cardStyle || {};
  const cid = String(card.cloudId || card.id || '');
  const downloaded = isCloud && ws.localCloudIds.has(cid);
  const myVote = isCloud ? Number(ws.votes[cid] || 0) : 0;

  const kv = [];
  if (card.kind === 'filament') {
    kv.push(['耗材种类', card.filamentType || 'PLA']);
    kv.push(['品牌', card.brand || '—']);
    kv.push(['参考单价', card.pricePerKg > 0 ? ('¥' + card.pricePerKg + ' / kg') : '未填写']);
    kv.push(['建议喷嘴温度', card.nozzleTemp ? (card.nozzleTemp + ' ℃') : '—']);
    kv.push(['建议热床温度', card.bedTemp ? (card.bedTemp + ' ℃') : '—']);
    kv.push(['流量比例', card.flowRatio || '—']);
    if (card.maxVolumetricSpeed) kv.push(['最大体积速度', card.maxVolumetricSpeed + ' mm³/s']);
    if (card.retraction) kv.push(['回抽建议', card.retraction]);
    if (card.dryingTip) kv.push(['烘干建议', card.dryingTip]);
    if (card.channelName) kv.push(['购买渠道', card.channelName]);
  } else if (card.kind === 'preset') {
    kv.push(['基准默认配置', card.basePreset || '0.20mm Standard']);
    kv.push(['修改项数量', (card.diffParams ? card.diffParams.length : 0) + ' 项（仅列改动项）']);
    kv.push(['适用机型', card.printerModel || '通用']);
    kv.push(['喷嘴直径', (card.nozzleDiameter || '0.4') + ' mm']);
    kv.push(['适用耗材', card.filamentType || 'PLA']);
  } else {
    kv.push(['测试类型', testTypeLabel(card.testType)]);
    kv.push(['模型文件', card.modelFileName || '未绑定']);
    kv.push(['文件体积', card.fileSize ? formatBytes(card.fileSize) : '—']);
    if (card.weightG) kv.push(['预估用料', card.weightG + ' g']);
    if (card.printTimeMin) kv.push(['预估耗时', card.printTimeMin + ' 分钟']);
  }

  let paramsSection = '';
  if (card.kind === 'preset') {
    const groups = new Map();
    for (const p of (Array.isArray(card.diffParams) ? card.diffParams : [])) {
      if (!p || typeof p !== 'object') continue;
      const gl = p.groupLabel || '其他';
      if (!groups.has(gl)) groups.set(gl, []);
      groups.get(gl).push(p);
    }
    if (groups.size) {
      paramsSection = '<div class="ws-param-groups">';
      for (const [gName, rows] of groups) {
        paramsSection += '<div class="ws-param-group"><h4>' + esc(gName) + '（已修改 ' + rows.length + ' 项）</h4><div class="ws-param-table">' +
          rows.map((p) => {
            const disp = p.displayValue || formatPreviewParamVal(p.key, p.value);
            return '<div class="ws-param-row"><span class="k">' + esc(p.label) + '</span>' +
              '<span class="v">' + (p.defaultValue && p.defaultValue !== disp ? '<span class="def">' + esc(p.defaultValue) + '</span>' : '') + esc(disp) + '</span></div>';
          }).join('') + '</div></div>';
      }
      paramsSection += '</div>';
    } else {
      paramsSection = '<div class="ws-note-box">该参数卡暂未记录相对默认配置的差异项。</div>';
    }
  }

  const coverStyleAttr = coverImgStyleAttr(style);
  const coverBlock = (style.layout === 'compare' && cmp)
    ? '<div class="ws-detail-compare">' +
        '<div class="ws-detail-compare-item"><img src="' + esc(cover) + '" alt="优化后"' + coverStyleAttr + '><span class="ws-compare-lbl">优化后</span></div>' +
        '<div class="ws-detail-compare-item"><img src="' + esc(cmp) + '" alt="默认对比"><span class="ws-compare-lbl">默认对比</span></div>' +
      '</div>'
    : '<div class="ws-detail-cover"><img src="' + esc(cover) + '" alt="' + esc(card.name) + '"' + coverStyleAttr + '></div>';

  const isMineMode = ws.modal && ws.modal.isMine;
  const isMyOwned = isMineMode || (isCloud && (card.isMine || ws.myCloudIds.has(cid)));
  const actionsLeft = isMineMode
    ? '<button type="button" class="ws-btn" data-ws-act="open-web-card" data-id="' + esc(card.id) + '">' + icon('i-globe') + '<span>在官网查看</span></button>' +
      '<button type="button" class="ws-btn ws-btn-danger" data-ws-act="delete-own-cloud" data-id="' + esc(card.id) + '">' + icon('i-trash') + '<span>从云端删除此预设</span></button>'
    : (isCloud
      ? '<button type="button" class="ws-btn' + (myVote === 1 ? ' is-up' : '') + '" data-ws-act="vote-up" data-id="' + esc(card.id) + '">👍 <span>' + (myVote === 1 ? '已赞' : '赞') + ' (' + (card.likes || 0) + ')</span></button>' +
        '<button type="button" class="ws-btn' + (myVote === -1 ? ' is-down' : '') + '" data-ws-act="vote-down" data-id="' + esc(card.id) + '">👎 <span>' + (myVote === -1 ? '已踩' : '踩') + ' (' + (card.dislikes || 0) + ')</span></button>' +
        '<button type="button" class="ws-btn" data-ws-act="report" data-id="' + esc(card.id) + '">举报</button>' +
        (isMyOwned ? '<button type="button" class="ws-btn ws-btn-danger" data-ws-act="delete-own-cloud" data-id="' + esc(card.id) + '">' + icon('i-trash') + '<span>删除我上传的</span></button>' : '') +
        (ws.adminSecret
          ? '<button type="button" class="ws-btn" data-ws-act="admin-hide" data-id="' + esc(card.id) + '">下架</button>' +
            '<button type="button" class="ws-btn ws-btn-danger" data-ws-act="admin-delete" data-id="' + esc(card.id) + '">彻底删除</button>'
          : '')
      : '<button type="button" class="ws-btn" data-ws-act="edit" data-id="' + esc(card.id) + '">' + icon('i-edit') + '<span>编辑与改样式</span></button>' +
        '<button type="button" class="ws-btn" data-ws-act="export-pkg" data-id="' + esc(card.id) + '">' + icon('i-copy') + '<span>导出分享包</span></button>' +
        '<button type="button" class="ws-btn" data-ws-act="publish" data-id="' + esc(card.id) + '">' + icon('i-upload') + '<span>' + (card.cloudId ? '同步更新云端' : '上传到打印工坊') + '</span></button>');

  let actionsRight = '';
  if (isMineMode) {
    actionsRight = '<span style="font-size:12px;color:var(--text-dim)">👍 ' + (card.likes || 0) + ' · 👎 ' + (card.dislikes || 0) + ' · ⬇ ' + (card.downloads || 0) + ' 次下载</span>';
  } else if (isCloud) {
    actionsRight = '<button type="button" class="ws-btn ws-btn-primary" data-ws-act="download" data-id="' + esc(card.id) + '"' + (downloaded ? ' disabled' : '') + '>' +
      icon(downloaded ? 'i-check' : 'i-download') + '<span>' + (downloaded ? '已保存到本地工坊' : '下载保存到本地工坊') + '</span></button>';
  } else if (card.kind === 'filament') {
    actionsRight = (card.channelUrl ? '<button type="button" class="ws-btn" data-ws-open-url="' + esc(card.channelUrl) + '">' + icon('i-globe') + '<span>打开购买渠道</span></button>' : '') +
      '<button type="button" class="ws-btn" data-ws-act="to-filaments" data-id="' + esc(card.id) + '">' + icon('i-box') + '<span>一键导入耗材管理</span></button>' +
      '<button type="button" class="ws-btn ws-btn-primary" data-ws-act="apply-filament-to-3mf" data-id="' + esc(card.id) + '">' + icon('i-download') + '<span>导入到 3MF</span></button>';
  } else if (card.kind === 'preset') {
    actionsRight = '<button type="button" class="ws-btn" data-ws-act="copy-params" data-id="' + esc(card.id) + '">' + icon('i-copy') + '<span>复制修改清单</span></button>' +
      '<button type="button" class="ws-btn" data-ws-act="export-json" data-id="' + esc(card.id) + '">' + icon('i-sliders') + '<span>导出预设 JSON</span></button>' +
      '<button type="button" class="ws-btn ws-btn-primary" data-ws-act="apply-to-3mf" data-id="' + esc(card.id) + '">' + icon('i-download') + '<span>导入到 3MF</span></button>';
  } else {
    actionsRight = '<button type="button" class="ws-btn ws-btn-primary" data-ws-act="open-slicer" data-id="' + esc(card.id) + '">' + icon('i-printer') + '<span>用切片软件打开 3MF</span></button>';
  }

  return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal">' +
    '<div class="ws-modal-head"><h2>' + esc(card.name) + ' · ' + esc(KIND_LABELS[card.kind] || '') + '</h2>' +
      '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
    '<div class="ws-modal-body">' +
      '<div class="ws-detail-top">' +
        coverBlock +
        '<div class="ws-detail-meta">' +
          '<div class="ws-sub-row"><span>作者：<b>' + esc(card.author || '本地工匠') + '</b></span>' +
            (card.tags && card.tags.length ? card.tags.map((tg) => '<span class="ws-chip">#' + esc(tg) + '</span>').join('') : '') +
          '</div>' +
          '<div class="ws-detail-kv">' + kv.map(([k, v]) => '<div class="ws-kv-box"><div class="ws-kv-k">' + esc(k) + '</div><div class="ws-kv-v">' + esc(v) + '</div></div>').join('') + '</div>' +
        '</div>' +
      '</div>' +
      paramsSection +
      (card.guide ? '<div class="ws-param-group" style="margin-top:12px"><h4>测试结果判读指南</h4><div class="ws-note-box">' + esc(card.guide) + '</div></div>' : '') +
      (card.note ? '<div class="ws-param-group" style="margin-top:12px"><h4>作者备注</h4><div class="ws-note-box">' + esc(card.note) + '</div></div>' : '') +
    '</div>' +
    '<div class="ws-modal-foot"><div style="display:flex;gap:8px;flex-wrap:wrap">' + actionsLeft + '</div><div style="display:flex;gap:8px;flex-wrap:wrap">' + actionsRight + '</div></div>' +
  '</div></div>';
}

function renderEditorModal(draft, isEdit) {
  if (!draft.cardStyle || typeof draft.cardStyle !== 'object') {
    draft.cardStyle = { layout: 'classic', accent: '#4f46e5', badge: '', badgePos: 'tr', pinnedKeys: [] };
  }
  const style = draft.cardStyle;
  const kindTabs = isEdit ? '' : '<div class="ws-seg" style="margin-bottom:10px">' +
    ['filament', 'preset', 'benchmark'].map((k) =>
      '<button type="button" class="ws-seg-btn' + (draft.kind === k ? ' active' : '') + '" data-ws-draft-kind="' + k + '">' + KIND_LABELS[k] + '</button>'
    ).join('') + '</div>';

  let specificHtml = '';
  if (draft.kind === 'filament') {
    const extFils = (ws.modal && Array.isArray(ws.modal.extractedFilaments) && ws.modal.extractedFilaments.length > 1)
      ? ws.modal.extractedFilaments : null;
    const slotBar = extFils
      ? '<div class="ws-slot-bar"><span>选择 3MF 中的耗材槽位：</span>' +
          extFils.map((f, idx) =>
            '<button type="button" class="ws-slot-pill' + (ws.modal.selectedFilSlot === idx ? ' active' : '') + '" data-ws-fil-slot="' + idx + '">' +
            '<span class="ws-dot" style="background:' + safeAccent(f.color) + '"></span>' + esc(f.name) + '</button>'
          ).join('') + '</div>'
      : '';
    const slicerList = (ws.modal && Array.isArray(ws.modal.slicerFilaments)) ? ws.modal.slicerFilaments : null;
    const slicerBar = slicerList
      ? '<div class="ws-slicer-fil-box">' +
          '<div class="ws-slicer-fil-head">' +
            '<span>本机切片软件耗材预设（共 ' + slicerList.length + ' 个，点击直接完整导入并绑定整槽替换）</span>' +
            '<button type="button" class="ws-btn ws-btn-sm" data-ws-draft-act="close-slicer-fil">收起</button>' +
          '</div>' +
          (slicerList.length
            ? '<div class="ws-slicer-fil-list">' + slicerList.map((sf, idx) => {
                const active = ws.modal.selectedSlicerFil === idx;
                const specs = [sf.filamentType, sf.nozzleTemp ? (sf.nozzleTemp + '℃') : '', sf.bedTemp ? ('热床' + sf.bedTemp + '℃') : '', sf.flowRatio ? ('流量' + sf.flowRatio) : ''].filter(Boolean).join(' · ');
                return '<button type="button" class="ws-slicer-fil-item' + (active ? ' active' : '') + '" data-ws-slicer-fil="' + idx + '">' +
                  '<span class="ws-slicer-fil-name">' + esc(sf.name) + '</span>' +
                  '<span class="ws-slicer-fil-meta"><em class="ws-slicer-badge">' + esc(sf.slicer) + '</em>' + esc(specs) + '</span>' +
                '</button>';
              }).join('') + '</div>'
            : '<div style="font-size:11.5px;color:var(--text-dim);padding:6px 2px">未在本机 Bambu Studio / OrcaSlicer / Creality Print 用户目录下发现自定义耗材预设。</div>') +
        '</div>'
      : '';
    const boundBadge = draft.slicerPresetName
      ? '<div class="ws-slicer-bound-tip">✓ 已关联本机切片预设 <b>' + esc(draft.slicerPresetName) + '</b>' +
          (draft.slicerPresetInherits ? ('（继承 ' + esc(draft.slicerPresetInherits) + '）') : '') +
          ' · 导入 3MF 时将整槽完整替换全部底层参数</div>'
      : '';
    specificHtml =
      '<div class="ws-extract-bar"><span>直接从 <b>.3mf</b> 或 <b>拓竹 / Orca 切片软件预设</b> 一键读取完整耗材丝参数</span>' +
        '<div style="display:flex;gap:6px;flex-shrink:0">' +
          '<button type="button" class="ws-btn ws-btn-primary ws-btn-sm" data-ws-draft-act="pick-slicer-fil">从切片预设导入</button>' +
          '<button type="button" class="ws-btn ws-btn-sm" data-ws-draft-act="extract-3mf-fil">从 3MF 提取</button>' +
        '</div></div>' +
      slicerBar +
      boundBadge +
      slotBar +
      '<div class="ws-row-3">' +
        '<div class="ws-field"><label>耗材种类</label><select data-f="filamentType">' +
          ws.filamentTypes.map((ft) => '<option value="' + esc(ft) + '"' + (draft.filamentType === ft ? ' selected' : '') + '>' + esc(ft) + '</option>').join('') +
        '</select></div>' +
        '<div class="ws-field"><label>品牌</label><input type="text" data-f="brand" value="' + esc(draft.brand || '') + '" placeholder="如 Bambu / JAYO / 易生"></div>' +
        '<div class="ws-field"><label>参考单价（元/kg）</label><input type="number" step="0.1" min="0" data-f="pricePerKg" value="' + esc(draft.pricePerKg || '') + '" placeholder="如 49"></div>' +
      '</div>' +
      '<div class="ws-row-3">' +
        '<div class="ws-field"><label>建议喷嘴温度（℃）</label><input type="text" data-f="nozzleTemp" value="' + esc(draft.nozzleTemp || '') + '" placeholder="如 210-230"></div>' +
        '<div class="ws-field"><label>建议热床温度（℃）</label><input type="text" data-f="bedTemp" value="' + esc(draft.bedTemp || '') + '" placeholder="如 55-65"></div>' +
        '<div class="ws-field"><label>流量比例</label><input type="text" data-f="flowRatio" value="' + esc(draft.flowRatio || '') + '" placeholder="如 0.98"></div>' +
      '</div>' +
      '<div class="ws-row-3">' +
        '<div class="ws-field"><label>最大体积速度 (mm³/s)</label><input type="text" data-f="maxVolumetricSpeed" value="' + esc(draft.maxVolumetricSpeed || '') + '" placeholder="如 21"></div>' +
        '<div class="ws-field"><label>回抽建议</label><input type="text" data-f="retraction" value="' + esc(draft.retraction || '') + '" placeholder="如 0.8 mm / 30 mm/s"></div>' +
        '<div class="ws-field"><label>烘干建议</label><input type="text" data-f="dryingTip" value="' + esc(draft.dryingTip || '') + '" placeholder="如 55℃ 烘 4 小时"></div>' +
      '</div>' +
      '<div class="ws-row-3">' +
        '<div class="ws-field"><label>购买渠道（平台/店铺）</label><input type="text" data-f="channelName" value="' + esc(draft.channelName || '') + '" placeholder="如 拼多多官方店 / 淘宝"></div>' +
        '<div class="ws-field"><label>渠道链接（可选，https://）</label><input type="url" data-f="channelUrl" value="' + esc(draft.channelUrl || '') + '" placeholder="https://..."></div>' +
        '<div class="ws-field"><label>耗材色点</label><input type="color" data-f="color" value="' + safeAccent(draft.color || '#64748b') + '" style="height:32px;padding:2px"></div>' +
      '</div>';
  } else if (draft.kind === 'preset') {
    const pinnedSet = new Set(style.pinnedKeys || []);
    const diffList = Array.isArray(draft.diffParams) ? draft.diffParams : [];
    const catalogOpts = ws.paramCatalog.map((c) => '<option value="' + esc(c.key) + '">' + esc(c.groupLabel + ' · ' + c.label) + '</option>').join('');
    const firstCatalogKey = ws.paramCatalog[0] ? ws.paramCatalog[0].key : '';
    specificHtml =
      '<div class="ws-extract-bar"><span>从模型库选 <b>.3mf</b> 自动识别相对 <b>0.20mm 默认</b> 修改过的工艺参数（未改项自动隐藏）</span>' +
        '<button type="button" class="ws-btn ws-btn-primary ws-btn-sm" data-ws-draft-act="extract-3mf-preset">从 3MF 一键提取</button></div>' +
      '<div class="ws-row-3">' +
        '<div class="ws-field"><label>基准默认配置</label><input type="text" data-f="basePreset" value="' + esc(draft.basePreset || '0.20mm Standard') + '"></div>' +
        '<div class="ws-field"><label>适用机型</label><input type="text" data-f="printerModel" value="' + esc(draft.printerModel || '') + '" placeholder="如 Bambu A1 / P1S / 通用"></div>' +
        '<div class="ws-field"><label>喷嘴 / 耗材</label><div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:6px"><input type="text" data-f="nozzleDiameter" value="' + esc(draft.nozzleDiameter || '0.4') + '" placeholder="0.4"><input type="text" data-f="filamentType" value="' + esc(draft.filamentType || 'PLA') + '" placeholder="PLA"></div></div>' +
      '</div>' +
      '<div class="ws-diff-box">' +
        '<div class="ws-diff-head"><span>仅显示已修改参数（' + diffList.length + ' 项 · 点 📌 固定最多 4 项到卡片正面）</span></div>' +
        (diffList.length ? diffList.map((p, i) =>
          '<div class="ws-diff-item">' +
            '<button type="button" class="ws-diff-pin' + (pinnedSet.has(p.key) ? ' is-on' : '') + '" data-ws-pin="' + esc(p.key) + '" title="固定到卡片正面显示">📌</button>' +
            '<span class="ws-diff-lbl" title="' + esc(p.key) + '">' + esc(p.label) + '<small>' + esc(p.groupLabel) + (p.defaultValue ? ' · 默认 ' + esc(p.defaultValue) : '') + '</small></span>' +
            renderDiffValueControl(p, i) +
            '<button type="button" class="ws-btn ws-btn-sm ws-btn-danger" data-ws-rm-diff="' + i + '">×</button>' +
          '</div>'
        ).join('') : '<div style="font-size:11.5px;color:var(--text-dim);padding:6px">暂未添加修改项：点上方「从 3MF 一键提取」或在下方手动添加。</div>') +
        '<div class="ws-diff-add">' +
          '<select id="ws-add-param-key">' + catalogOpts + '</select>' +
          '<span id="ws-add-param-val-wrap" style="display:contents">' + renderAddParamValControl(firstCatalogKey) + '</span>' +
          '<button type="button" class="ws-btn ws-btn-sm" data-ws-draft-act="add-diff">+ 添加改动项</button>' +
        '</div>' +
      '</div>';
  } else {
    specificHtml =
      '<div class="ws-extract-bar"><span>' + (draft.modelFileName ? ('已绑定：<b>' + esc(draft.modelFileName) + '</b>（' + formatBytes(draft.fileSize || 0) + '）') : '选择常用测试件 <b>.3mf</b>（自动读取内嵌图或 3D 渲染缩略图）') + '</span>' +
        '<button type="button" class="ws-btn ws-btn-primary ws-btn-sm" data-ws-draft-act="pick-benchmark">选择测试件 3MF</button></div>' +
      '<div class="ws-row-3">' +
        '<div class="ws-field"><label>测试类型</label><select data-f="testType">' +
          ws.testTypes.map((tt) => '<option value="' + esc(tt.id) + '"' + (draft.testType === tt.id ? ' selected' : '') + '>' + esc(tt.label) + '</option>').join('') +
        '</select></div>' +
        '<div class="ws-field"><label>预估耗材 (g)</label><input type="number" step="0.1" min="0" data-f="weightG" value="' + esc(draft.weightG || '') + '" placeholder="如 12.5"></div>' +
        '<div class="ws-field"><label>预估耗时（分钟）</label><input type="number" min="0" data-f="printTimeMin" value="' + esc(draft.printTimeMin || '') + '" placeholder="如 35"></div>' +
      '</div>' +
      '<div class="ws-field"><label>测试结果判读指南（怎么看打出来好不好）</label><textarea data-f="guide" placeholder="如：观察桥接底面是否下垂、烟囱接缝是否明显…">' + esc(draft.guide || '') + '</textarea></div>';
  }

  return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal">' +
    '<div class="ws-modal-head"><h2>' + (isEdit ? '编辑卡片与样式' : '创建打印工坊卡片') + '</h2>' +
      '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
    '<div class="ws-modal-body">' +
      kindTabs +
      '<div class="ws-editor-grid">' +
        '<div class="ws-form">' +
          '<div class="ws-row">' +
            '<div class="ws-field"><label>卡片名称 *</label><input type="text" data-f="name" value="' + esc(draft.name || '') + '" placeholder="如 手办 0.12 高精配置 / 拓竹 PETG-HF"></div>' +
            '<div class="ws-field"><label>作者昵称</label><input type="text" data-f="author" value="' + esc(draft.author || ws.authorProfile.nickname || '') + '" placeholder="如 本地工匠"></div>' +
          '</div>' +
          '<div class="ws-row">' +
            '<div class="ws-field"><label>封面图片（选图或直接 Ctrl+V 粘贴截图）</label><div style="display:flex;gap:6px;flex-wrap:wrap">' +
              '<button type="button" class="ws-btn ws-btn-sm" data-ws-draft-act="pick-cover">上传封面图</button>' +
              (style.layout === 'compare' ? '<button type="button" class="ws-btn ws-btn-sm" data-ws-draft-act="pick-compare">上传对比图</button>' : '') +
              (draft.image || draft.compareImage ? '<button type="button" class="ws-btn ws-btn-sm" data-ws-draft-act="clear-cover">清除</button>' : '') +
            '</div></div>' +
            '<div class="ws-field"><label>TAG 标签（已选 ' + (Array.isArray(draft.tags) ? draft.tags.length : 0) + '/' + MAX_CARD_TAGS + ' · 输入文字按回车生成）</label>' +
              '<div class="ws-tag-input-box" data-ws-tag-box="edit">' +
                (Array.isArray(draft.tags) ? draft.tags : []).map((tg) =>
                  '<span class="ws-tag-chip">#' + esc(tg) + '<button type="button" class="ws-tag-chip-x" data-ws-edit-tag="' + esc(tg) + '" aria-label="移除标签">×</button></span>'
                ).join('') +
                ((Array.isArray(draft.tags) ? draft.tags.length : 0) < MAX_CARD_TAGS
                  ? '<input type="text" id="ws-edit-tag-input" class="ws-tag-inline-input" maxlength="16" placeholder="' + ((draft.tags && draft.tags.length) ? '继续输入按回车…' : '输入标签按回车生成…') + '">'
                  : '<span class="ws-tag-limit-tip">已达 ' + MAX_CARD_TAGS + ' 个上限</span>') +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="ws-tag-picker">' +
            tagsForKind(draft.kind).map((tg) => {
              const on = Array.isArray(draft.tags) && draft.tags.includes(tg);
              return '<button type="button" class="ws-tag-pick' + (on ? ' is-on' : '') + '" data-ws-edit-tag="' + esc(tg) + '">#' + esc(tg) + '</button>';
            }).join('') +
          '</div>' +
          specificHtml +
          '<div class="ws-field"><label>实测说明 / 避坑备注</label><textarea data-f="note" placeholder="补充你的实测心得、适用耗材或注意事项…">' + esc(draft.note || '') + '</textarea></div>' +
        '</div>' +
        '<div class="ws-preview-col">' +
          '<div class="ws-preview-title">实时卡片效果预览</div>' +
          '<div id="ws-live-preview">' + renderCardHtml(draft, { preview: true }) + '</div>' +
          (draft.image
            ? (() => {
                const cf = coverFrameOf(style);
                return '<div class="ws-cover-tip">可直接在上方预览图拖动位置、滚轮缩放</div>' +
                  '<div class="ws-cover-panel">' +
                    '<div class="ws-cover-panel-head">' +
                      '<div class="ws-cover-fits">' +
                        '<button type="button" class="ws-cover-fit-btn' + (cf.fit === 'cover' ? ' active' : '') + '" data-ws-cover-fit="cover">裁切填满</button>' +
                        '<button type="button" class="ws-cover-fit-btn' + (cf.fit === 'contain' ? ' active' : '') + '" data-ws-cover-fit="contain">完整显示</button>' +
                      '</div>' +
                      '<span class="ws-cover-xy" id="ws-cover-xy">X ' + Math.round(cf.x) + '% · Y ' + Math.round(cf.y) + '%</span>' +
                      '<button type="button" class="ws-btn ws-btn-sm" data-ws-cover-reset="1">重置</button>' +
                    '</div>' +
                    '<div class="ws-cover-zoom-row">' +
                      '<span>缩放</span>' +
                      '<input type="range" min="50" max="300" step="1" data-cover-scale="1" value="' + Math.round(cf.scale * 100) + '">' +
                      '<span class="ws-cover-zoom-val" id="ws-cover-zoom-val">' + Math.round(cf.scale * 100) + '%</span>' +
                    '</div>' +
                  '</div>';
              })()
            : '') +
          '<div class="ws-style-panel">' +
            '<div class="ws-preview-title">自定义卡片样式</div>' +
            '<div class="ws-layout-picks">' +
              LAYOUT_OPTIONS.map((lo) => '<button type="button" class="ws-layout-btn' + (style.layout === lo.id ? ' active' : '') + '" data-ws-layout="' + lo.id + '">' + lo.label + '</button>').join('') +
            '</div>' +
            '<div class="ws-field"><label>卡片强调色</label><div class="ws-swatches">' +
              ACCENTS.map((c) => '<button type="button" class="ws-swatch' + (safeAccent(style.accent).toLowerCase() === c ? ' active' : '') + '" style="background:' + c + '" data-ws-accent="' + c + '"></button>').join('') +
              '<input type="color" data-style="accent" value="' + safeAccent(style.accent) + '" style="width:24px;height:24px;padding:0;border:0;background:none;cursor:pointer">' +
            '</div></div>' +
            '<div class="ws-row">' +
              '<div class="ws-field"><label>封面角标文案</label><input type="text" data-style="badge" maxlength="18" value="' + esc(style.badge || '') + '" placeholder="如 0.4喷嘴可打"></div>' +
              '<div class="ws-field"><label>角标位置</label><select data-style="badgePos"><option value="tr"' + (style.badgePos !== 'tl' ? ' selected' : '') + '>右上角</option><option value="tl"' + (style.badgePos === 'tl' ? ' selected' : '') + '>左上角</option></select></div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="ws-modal-foot">' +
      '<span style="font-size:11.5px;color:var(--text-dim)">保存后可随时上传至云端广场或导出 .pscard 分享包</span>' +
      '<div style="display:flex;gap:8px">' +
        '<button type="button" class="ws-btn" data-ws-close="1">取消</button>' +
        '<button type="button" class="ws-btn ws-btn-primary" data-ws-draft-act="save"' + (ws.busy ? ' disabled' : '') + '>' + (isEdit ? '保存修改' : '创建卡片') + '</button>' +
      '</div>' +
    '</div>' +
  '</div></div>';
}

function renderCloudModal(cfg) {
  return '<div class="ws-modal-bg" data-ws-close-bg="1"><div class="ws-modal is-narrow">' +
    '<div class="ws-modal-head"><h2>云端广场设置（免费 Supabase 方案）</h2>' +
      '<button type="button" class="ws-btn ws-btn-sm" data-ws-close="1">' + icon('i-close') + '</button></div>' +
    '<div class="ws-modal-body"><div class="ws-form">' +
      '<div class="ws-note-box">免费开通步骤：\n1. 打开 supabase.com 免费创建项目 → 进入 SQL Editor\n2. 点击下方「复制建表 SQL」粘贴并运行，自动建好卡片表、更新 RPC 与公开附件桶\n3. 在 Project Settings → API 复制 Project URL 和 anon public key 填在下方即可</div>' +
      '<div class="ws-field"><label>Supabase Project URL</label><input type="url" id="ws-cloud-url" value="' + esc(cfg.cloudUrl || '') + '" placeholder="https://xxxxxx.supabase.co"></div>' +
      '<div class="ws-field"><label>Supabase Anon Public Key</label><input type="text" id="ws-cloud-key" value="' + esc(cfg.cloudAnonKey || '') + '" placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6..."></div>' +
      '<div class="ws-field"><label>我的创作者昵称（上传云端时显示）</label><input type="text" id="ws-cloud-nick" value="' + esc(ws.authorProfile.nickname || '') + '" placeholder="如 小王玩3D打印"></div>' +
    '</div></div>' +
    '<div class="ws-modal-foot">' +
      '<div style="display:flex;gap:8px">' +
        '<button type="button" class="ws-btn" data-ws-cloud-act="copy-sql">' + icon('i-copy') + '<span>复制免费建表 SQL</span></button>' +
        '<button type="button" class="ws-btn" data-ws-cloud-act="test">测试连接</button>' +
      '</div>' +
      '<div style="display:flex;gap:8px">' +
        '<button type="button" class="ws-btn" data-ws-close="1">关闭</button>' +
        '<button type="button" class="ws-btn ws-btn-primary" data-ws-cloud-act="save">保存配置</button>' +
      '</div>' +
    '</div>' +
  '</div></div>';
}

function updateLivePreviewOnly() {
  if (!ws.modal || ws.modal.type !== 'edit') return;
  const host = rootEl && rootEl.querySelector('#ws-live-preview');
  if (host) host.innerHTML = renderCardHtml(ws.modal.draft, { preview: true });
}

/* ==================== 应用内模型库 3MF 选择器（免跳系统资源管理器） ==================== */

function renderPickerShell() {
  if (!rootEl) return;
  ensureShell();
  const host = rootEl.querySelector('#ws-picker-host');
  if (!host) return;
  const pk = ws.picker;
  if (!pk) {
    host.innerHTML = '';
    return;
  }
  const footLeft = pk.mode === 'apply-preset'
    ? '<label class="ws-pick-opt"><input type="checkbox" id="ws-picker-open-after"' + (pk.openAfter ? ' checked' : '') + '><span>写入后直接用切片软件打开</span></label>'
    : (pk.mode === 'apply-filament'
      ? '<div class="ws-pick-foot-opts">' +
          '<select class="ws-pick-scope" id="ws-picker-slot-scope">' +
            '<option value="first"' + (pk.slotScope !== 'all' ? ' selected' : '') + '>仅替换 1 号槽位</option>' +
            '<option value="all"' + (pk.slotScope === 'all' ? ' selected' : '') + '>替换全部槽位</option>' +
          '</select>' +
          '<label class="ws-pick-opt"><input type="checkbox" id="ws-picker-open-after"' + (pk.openAfter ? ' checked' : '') + '><span>写入后直接用切片软件打开</span></label>' +
        '</div>'
      : '<span style="font-size:11.5px;color:var(--text-dim)">点选模型库中的 3MF 即可直接导入，无需跳出系统资源管理器</span>');

  host.innerHTML =
    '<div class="ws-picker-bg" data-ws-picker-close-bg="1">' +
      '<div class="ws-picker-modal">' +
        '<div class="ws-modal-head"><h2>' + esc(pk.title) + '</h2>' +
          '<button type="button" class="ws-btn ws-btn-sm" data-ws-picker-close="1">' + icon('i-close') + '</button></div>' +
        (pk.subtitle ? '<div class="ws-picker-sub">' + esc(pk.subtitle) + '</div>' : '') +
        '<div class="ws-picker-bar">' +
          '<input type="search" class="ws-search" id="ws-picker-search" value="' + esc(pk.keyword || '') + '" placeholder="搜索模型库中的 3MF 名称、文件名、标签…">' +
          '<span class="ws-picker-count" id="ws-picker-count">加载中…</span>' +
        '</div>' +
        '<div class="ws-picker-body" id="ws-picker-body"></div>' +
        '<div class="ws-modal-foot">' +
          '<div>' + footLeft + '</div>' +
          '<div style="display:flex;gap:8px">' +
            '<button type="button" class="ws-btn" data-ws-pick-external="1">' + icon('i-folder-open') + '<span>从电脑选外部文件…</span></button>' +
            '<button type="button" class="ws-btn" data-ws-picker-close="1">取消</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  localizeTree(host, '.ws-pick-name, .ws-picker-sub');
  const inp = host.querySelector('#ws-picker-search');
  if (inp) setTimeout(() => inp.focus(), 20);
}

function renderPickerBody() {
  if (!rootEl || !ws.picker) return;
  const pk = ws.picker;
  const countEl = rootEl.querySelector('#ws-picker-count');
  if (countEl) {
    countEl.textContent = pk.loading && !pk.items.length
      ? '正在读取模型库…'
      : ('共 ' + (pk.total || 0) + ' 个 3MF 模型');
  }
  const body = rootEl.querySelector('#ws-picker-body');
  if (!body) return;
  if (pk.loading && !pk.items.length) {
    body.innerHTML = '<div class="ws-empty"><p>正在读取模型库中的 3MF…</p></div>';
    return;
  }
  if (!pk.items.length) {
    body.innerHTML = '<div class="ws-empty">' +
      '<h3>' + (pk.keyword ? '没有找到匹配的 3MF 模型' : '模型库里还没有可用的 3MF 模型') + '</h3>' +
      '<p>' + (pk.keyword ? '换个关键词试试，或点击下方按钮从电脑选择其他 3MF 文件。' : '你可以先在主界面添加模型目录，或直接点击下方按钮从电脑选择 3MF 文件。') + '</p>' +
      '<div class="ws-empty-actions"><button type="button" class="ws-btn ws-btn-primary" data-ws-pick-external="1">' + icon('i-folder-open') + '<span>从电脑选外部文件…</span></button></div>' +
    '</div>';
    return;
  }
  const cards = pk.items.map((m, idx) => {
    const thumb = m.thumbnail ? ('shelf://thumbs/' + encodeURIComponent(m.thumbnail)) : 'assets/placeholder.svg';
    const name = m.title || m.fileName || '未命名 3MF';
    const plates = (m.meta && Number(m.meta.plateCount) > 1) ? ('<span class="ws-pick-plates">' + m.meta.plateCount + ' 盘</span>') : '';
    const colors = (m.meta && Array.isArray(m.meta.filamentColors)) ? m.meta.filamentColors.slice(0, 4) : [];
    const dots = colors.length
      ? '<span class="ws-pick-dots">' + colors.map((c) => '<i style="background:' + safeAccent(c) + '"></i>').join('') + '</span>'
      : '';
    return '<button type="button" class="ws-pick-card" data-ws-pick-idx="' + idx + '" title="' + esc(m.path || name) + '">' +
      '<div class="ws-pick-thumb"><img src="' + esc(thumb) + '" alt="' + esc(name) + '" loading="lazy">' + plates + '</div>' +
      '<div class="ws-pick-info">' +
        '<div class="ws-pick-name">' + esc(name) + '</div>' +
        '<div class="ws-pick-meta"><span>' + esc(m.size ? formatBytes(m.size) : '3MF') + '</span>' + dots + '</div>' +
      '</div>' +
    '</button>';
  }).join('');
  const more = pk.items.length < pk.total
    ? '<div class="ws-load-more"><button type="button" class="ws-btn" data-ws-pick-more="1"' + (pk.loading ? ' disabled' : '') + '>' +
        (pk.loading ? '加载中…' : ('加载更多（已显示 ' + pk.items.length + ' / ' + pk.total + '）')) + '</button></div>'
    : '';
  body.innerHTML = '<div class="ws-pick-grid">' + cards + '</div>' + more;
  localizeTree(body, '.ws-pick-name');
}

async function queryPickerModels({ append = false } = {}) {
  if (!ws.picker) return;
  const seq = ++pickerReqSeq;
  const pk = ws.picker;
  pk.loading = true;
  if (!append) pk.items = [];
  renderPickerBody();
  try {
    const res = await api.query({
      format: '3mf',
      keyword: pk.keyword || '',
      sortBy: 'mtime',
      sortDir: 'desc',
      limit: 48,
      offset: append ? pk.items.length : 0,
      project: 'card',
    });
    if (seq !== pickerReqSeq || !ws.picker) return;
    const rows = (Array.isArray(res && res.items) ? res.items : []).filter((m) => m && m.path);
    pk.items = append ? pk.items.concat(rows) : rows;
    pk.total = Number(res && res.total) || pk.items.length;
  } catch (_) {
    if (seq !== pickerReqSeq || !ws.picker) return;
  } finally {
    if (seq === pickerReqSeq && ws.picker) {
      ws.picker.loading = false;
      renderPickerBody();
    }
  }
}

function openLibrary3mfPicker(mode, card = null) {
  const meta = {
    'extract-preset': {
      title: '从模型库选择 3MF · 提取工艺参数',
      subtitle: '自动识别相对 0.20mm 默认修改过的工艺参数（未改项自动隐藏）',
    },
    'extract-filament': {
      title: '从模型库选择 3MF · 提取耗材参数',
      subtitle: '自动读取 3MF 中耗材槽位的温度、流量比例、最大体积速度与回抽',
    },
    'pick-benchmark': {
      title: '从模型库选择 3MF · 绑定标准测试件',
      subtitle: '将所选 3MF 复制并绑定到当前标准测试件卡片',
    },
    'apply-preset': {
      title: '将参数导入到模型库 3MF',
      subtitle: card
        ? ('将「' + card.name + '」的 ' + ((card.diffParams && card.diffParams.length) || 0) + ' 项改动参数写入目标 3MF（同目录生成新副本，不覆盖原文件）')
        : '将当前参数卡的改动项写入所选 3MF（同目录生成新副本，不覆盖原文件）',
    },
    'apply-filament': {
      title: '将耗材预设导入到模型库 3MF',
      subtitle: card
        ? ('用「' + card.name + '」替换目标 3MF 的耗材丝预设（同目录生成新副本，不覆盖原文件）')
        : '用当前耗材卡替换所选 3MF 的耗材丝预设（同目录生成新副本，不覆盖原文件）',
    },
  }[mode] || { title: '从模型库选择 3MF', subtitle: '' };

  ws.picker = {
    mode,
    card,
    title: meta.title,
    subtitle: meta.subtitle,
    keyword: '',
    items: [],
    total: 0,
    loading: true,
    openAfter: false,
    slotScope: 'first',
  };
  renderPickerShell();
  queryPickerModels({ append: false });
}

function closeLibrary3mfPicker() {
  if (!ws.picker) return;
  ws.picker = null;
  renderPickerShell();
}

async function applySelected3mfPath(filePath) {
  if (!filePath || !ws.picker) return;
  const { mode, card, openAfter, slotScope } = ws.picker;
  closeLibrary3mfPicker();

  if (mode === 'extract-preset') {
    if (!ws.modal || ws.modal.type !== 'edit') return;
    const d = ws.modal.draft;
    const info = await api.workshopInspect3mf(filePath);
    const pr = info.processPreset;
    if (!d.name) d.name = pr.name;
    d.basePreset = pr.basePreset || '0.20mm Standard';
    d.printerModel = pr.printerModel || d.printerModel;
    d.nozzleDiameter = pr.nozzleDiameter || '0.4';
    d.filamentType = pr.filamentType || d.filamentType;
    d.diffParams = pr.diffParams || [];
    d.rawDiffMap = pr.rawDiffMap || {};
    d.cardStyle = { ...(d.cardStyle || {}), pinnedKeys: (pr.pinnedKeys || []).slice(0, 4) };
    if (!d.image && info.image) d.image = info.image;
    emitToast('success', '已从 3MF 提取 ' + d.diffParams.length + ' 项修改过的工艺参数（默认项已自动隐藏）');
    renderModal();
    return;
  }

  if (mode === 'extract-filament') {
    if (!ws.modal || ws.modal.type !== 'edit') return;
    const d = ws.modal.draft;
    const info = await api.workshopInspect3mf(filePath);
    const list = Array.isArray(info.filaments) ? info.filaments : [];
    if (!list.length) { emitToast('warn', '未在该 3MF 中找到耗材槽位配置'); return; }
    ws.modal.extractedFilaments = list;
    ws.modal.selectedFilSlot = 0;
    applyFilamentSlotToDraft(d, list[0], !d.name);
    if (!d.image && info.image) d.image = info.image;
    emitToast('success', '已从 3MF 提取耗材参数：' + list[0].name + (list.length > 1 ? '（可切换其他槽位）' : ''));
    renderModal();
    return;
  }

  if (mode === 'pick-benchmark') {
    if (!ws.modal || ws.modal.type !== 'edit') return;
    const d = ws.modal.draft;
    const imp = await api.workshopImportBenchmark(filePath);
    d.modelFile = imp.modelFile;
    d.modelFileName = imp.modelFileName;
    d.fileSize = imp.fileSize;
    d.plateCount = imp.plateCount;
    if (imp.weightG != null) d.weightG = imp.weightG;
    if (!d.name) d.name = imp.suggestedName;
    if (!d.image && imp.image) d.image = imp.image;
    emitToast('success', '已导入测试件 3MF：' + imp.modelFileName);
    renderModal();
    return;
  }

  if (mode === 'apply-preset' && card) {
    await runLocked(async () => {
      const r = await api.workshopApplyPresetTo3mf(card.id, filePath, { openAfter: !!openAfter });
      if (r && r.ok) {
        emitToast('success', '已将 ' + r.appliedCount + ' 项参数写入新副本：' + r.fileName + (openAfter ? '（正在用切片软件打开）' : ''));
      }
    });
    return;
  }

  if (mode === 'apply-filament' && card) {
    await runLocked(async () => {
      const r = await api.workshopApplyFilamentTo3mf(card.id, filePath, { slotScope: slotScope || 'first', openAfter: !!openAfter });
      if (r && r.ok) {
        const slotTxt = (r.replacedSlots && r.replacedSlots.length > 1)
          ? ('全部 ' + r.replacedSlots.length + ' 个槽位')
          : ('1 号槽位');
        const modeTxt = r.rebasedCrossPrinter
          ? ('检测到跨机型（' + (r.sourceModelTag || '源机型') + ' → ' + (r.targetModelTag || '目标机型') + '），已自动切换「' + (r.matchedPresetName || card.name) + '」原生底座并叠加 ' + (r.diffKeys ? r.diffKeys.length : 0) + ' 项自定义温度/参数替换 ' + slotTxt)
          : (r.exactPresetMatch
              ? ('已匹配本机 ' + (r.matchedSlicer || '切片软件') + ' 预设「' + (r.matchedPresetName || card.name) + '」整槽替换 ' + slotTxt)
              : ('已按 ' + (r.materialFamily || card.filamentType || '耗材') + ' 完整基准整槽替换 ' + slotTxt));
        emitToast('success', modeTxt + ' → ' + r.fileName + (openAfter ? '（正在用切片软件打开）' : ''), { duration: 5500 });
      }
    });
  }
}

/* ==================== 数据拉取与业务动作（含请求序号防竞态） ==================== */

function syncLocalCloudIds() {
  ws.localCloudIds = new Set(ws.items.map((x) => x && x.cloudId).filter(Boolean).map(String));
}

async function loadLocal() {
  const seq = ++reqSeq;
  try {
    const res = await api.workshopList({
      kind: ws.kind,
      keyword: ws.keyword,
      sort: ws.sort === 'latest' || ws.sort === 'downloads' || ws.sort === 'likes' ? 'updated' : ws.sort,
    });
    if (seq !== reqSeq) return;
    let list = Array.isArray(res.items) ? res.items : [];
    if (ws.tag) {
      list = list.filter((it) => Array.isArray(it.tags) && it.tags.includes(ws.tag));
    }
    ws.items = list;
    if (Array.isArray(res.localCloudIds)) {
      ws.localCloudIds = new Set(res.localCloudIds.map(String));
    } else {
      syncLocalCloudIds();
    }
    ws.stats = res.stats || ws.stats;
    ws.authorProfile = res.authorProfile || ws.authorProfile;
    ws.cloudStatus = res.cloudStatus || ws.cloudStatus;
    ws.paramCatalog = Array.isArray(res.paramCatalog) ? res.paramCatalog : ws.paramCatalog;
    ws.testTypes = Array.isArray(res.testTypes) ? res.testTypes : ws.testTypes;
    ws.filamentTypes = Array.isArray(res.filamentTypes) ? res.filamentTypes : ws.filamentTypes;
    if (res.presetTags && typeof res.presetTags === 'object') ws.presetTags = res.presetTags;
    renderShellControls();
    renderBody();
  } catch (_) { /* api.js 已统一 Toast */ }
}

async function loadCloud({ append = false } = {}) {
  const seq = ++reqSeq;
  const targetPage = append ? (ws.cloudPage + 1) : 1;
  ws.cloudLoading = true;
  ws.cloudError = '';
  if (!append) { ws.cloudPage = 1; ws.cloudHasMore = false; }
  renderShellControls();
  renderBody();
  try {
    const res = await api.workshopCloudList({
      kind: ws.kind,
      keyword: ws.keyword,
      tag: ws.tag,
      sort: ws.sort === 'updated' || ws.sort === 'name' || ws.sort === 'price' ? 'latest' : ws.sort,
      page: targetPage,
      pageSize: 24,
    });
    if (seq !== reqSeq) return;
    ws.cloudStatus.configured = !!res.configured;
    const rows = Array.isArray(res.items) ? res.items : [];
    ws.cloudItems = append ? ws.cloudItems.concat(rows) : rows;
    ws.cloudPage = targetPage;
    ws.cloudHasMore = !!res.hasMore;
  } catch (e) {
    if (seq !== reqSeq) return;
    ws.cloudError = (e && e.message) || '云端加载失败';
    if (!append) ws.cloudItems = [];
  } finally {
    if (seq === reqSeq) {
      ws.cloudLoading = false;
      renderShellControls();
      renderBody();
    }
  }
}

async function loadMine({ silent = false } = {}) {
  const seq = silent ? reqSeq : ++reqSeq;
  if (!silent) {
    ws.mineLoading = true;
    ws.mineError = '';
    renderShellControls();
    renderBody();
  }
  try {
    const res = await api.workshopCloudListMine();
    if (!silent && seq !== reqSeq) return;
    if (res && res.needsSqlUpgrade) {
      ws.mineItems = [];
      ws.myCloudIds = new Set();
      if (!silent) ws.mineError = '云端数据库尚未启用「我的上传」函数，请先在 Supabase SQL 编辑器补跑增量 SQL 后点重试';
      return;
    }
    const rows = Array.isArray(res && res.items) ? res.items : [];
    ws.mineItems = rows;
    ws.myCloudIds = new Set(rows.map((x) => String(x.cloudId || x.id)));
  } catch (e) {
    if (!silent && seq === reqSeq) {
      ws.mineError = (e && e.message) || '读取我的上传失败（如刚升级请在 Supabase 补跑新版 SQL）';
      ws.mineItems = [];
    }
  } finally {
    if (!silent && seq === reqSeq) {
      ws.mineLoading = false;
      renderShellControls();
      renderBody();
    } else if (silent) {
      renderShellControls();
    }
  }
}

function reloadActiveTab() {
  if (ws.tab === 'cloud') {
    if (ws.cloudStatus.configured) loadMine({ silent: true }).catch(() => {});
    return loadCloud({ append: false });
  }
  if (ws.tab === 'mine') return loadMine({ silent: false });
  return loadLocal().then(() => {
    if (ws.cloudStatus.configured) loadMine({ silent: true }).catch(() => {});
  });
}

function makeEmptyDraft(kind) {
  const k = (kind === 'filament' || kind === 'benchmark') ? kind : 'preset';
  return {
    kind: k,
    name: '',
    author: ws.authorProfile.nickname || '',
    image: null,
    compareImage: null,
    tags: [],
    note: '',
    cardStyle: { layout: 'classic', accent: '#4f46e5', badge: '', badgePos: 'tr', pinnedKeys: [] },
    brand: '',
    filamentType: 'PLA',
    color: '#64748b',
    pricePerKg: 0,
    nozzleTemp: '',
    bedTemp: '',
    flowRatio: '',
    maxVolumetricSpeed: '',
    retraction: '',
    dryingTip: '',
    channelName: '',
    channelUrl: '',
    basePreset: '0.20mm Standard',
    printerModel: '',
    nozzleDiameter: '0.4',
    diffParams: [],
    rawDiffMap: {},
    testType: 'benchy',
    modelFile: null,
    modelFileName: '',
    fileSize: 0,
    weightG: null,
    printTimeMin: null,
    guide: '',
  };
}

function applyFilamentSlotToDraft(d, f, forceOverwriteName = false) {
  if (!f) return;
  if (forceOverwriteName || !d.name) d.name = f.name || d.name;
  d.brand = f.brand || d.brand;
  d.filamentType = f.filamentType || d.filamentType;
  if (f.color) d.color = f.color;
  d.nozzleTemp = f.nozzleTemp || '';
  d.bedTemp = f.bedTemp || '';
  d.flowRatio = f.flowRatio || '';
  d.maxVolumetricSpeed = f.maxVolumetricSpeed || '';
  d.retraction = f.retraction || '';
  if (f.pricePerKg > 0) d.pricePerKg = f.pricePerKg;
  if (f.slicerPresetName || f.name) d.slicerPresetName = f.slicerPresetName || f.name;
  if (f.slicerPresetInherits != null || f.inherits != null) {
    d.slicerPresetInherits = f.slicerPresetInherits || f.inherits || '';
  }
  if (f.slicerFilamentId != null || f.filamentId != null) {
    d.slicerFilamentId = f.slicerFilamentId || f.filamentId || '';
  }
  if (f.rawFilamentProfile && typeof f.rawFilamentProfile === 'object') {
    d.rawFilamentProfile = { ...f.rawFilamentProfile };
  }
}

function openCreateModal(kind) {
  ws.modal = { type: 'edit', isEdit: false, draft: makeEmptyDraft(kind) };
  renderModal();
}

function openEditModal(card) {
  const clone = JSON.parse(JSON.stringify(card));
  if (!clone.cardStyle) clone.cardStyle = { layout: 'classic', accent: '#4f46e5', badge: '', badgePos: 'tr', pinnedKeys: [] };
  ws.modal = { type: 'edit', isEdit: true, editId: card.id, draft: clone };
  renderModal();
}

async function openCloudConfigModal() {
  try {
    const cfg = await api.workshopCloudConfig();
    ws.modal = { type: 'cloud', cfg };
    renderModal();
  } catch (_) { /* ignore */ }
}

function syncBusyButtons() {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-ws-draft-act="save"], [data-ws-pub-act="confirm"], [data-ws-id-act="save"], [data-ws-admin-act="verify"]')
    .forEach((btn) => { btn.disabled = !!ws.busy; });
}

async function runLocked(fn) {
  if (ws.busy) return;
  ws.busy = true;
  syncBusyButtons();
  try { return await fn(); }
  finally {
    ws.busy = false;
    syncBusyButtons();
  }
}

async function handleDraftAction(act) {
  if (!ws.modal || ws.modal.type !== 'edit') return;
  const d = ws.modal.draft;

  if (act === 'pick-cover') {
    const r = await api.workshopPickImage().catch(() => null);
    if (r && r.fileName) {
      d.image = r.fileName;
      resetCoverFrame(d.cardStyle);
      renderModal();
    }
    return;
  }
  if (act === 'pick-compare') {
    const r = await api.workshopPickImage().catch(() => null);
    if (r && r.fileName) { d.compareImage = r.fileName; renderModal(); }
    return;
  }
  if (act === 'clear-cover') {
    d.image = null;
    d.compareImage = null;
    resetCoverFrame(d.cardStyle, { resetFit: true });
    renderModal();
    return;
  }
  if (act === 'extract-3mf-preset') {
    openLibrary3mfPicker('extract-preset');
    return;
  }
  if (act === 'extract-3mf-fil') {
    openLibrary3mfPicker('extract-filament');
    return;
  }
  if (act === 'pick-slicer-fil') {
    const list = await api.workshopListSlicerFilaments().catch(() => []);
    if (!ws.modal || ws.modal.type !== 'edit') return;
    ws.modal.slicerFilaments = Array.isArray(list) ? list : [];
    ws.modal.selectedSlicerFil = -1;
    renderModal();
    return;
  }
  if (act === 'close-slicer-fil') {
    if (ws.modal && ws.modal.type === 'edit') {
      ws.modal.slicerFilaments = null;
      renderModal();
    }
    return;
  }
  if (act === 'pick-benchmark') {
    openLibrary3mfPicker('pick-benchmark');
    return;
  }
  if (act === 'add-diff') {
    const keyEl = rootEl.querySelector('#ws-add-param-key');
    const valEl = rootEl.querySelector('#ws-add-param-val');
    const key = keyEl ? keyEl.value : '';
    const val = valEl ? valEl.value.trim() : '';
    if (!key || !val) { emitToast('warn', '请选择参数并填写修改后的值'); return; }
    const cat = ws.paramCatalog.find((c) => c.key === key) || { label: key, group: 'other', groupLabel: '其他', defaultValue: '' };
    const disp = formatPreviewParamVal(key, val);
    const list = Array.isArray(d.diffParams) ? d.diffParams : [];
    const existing = list.find((p) => p.key === key);
    if (existing) {
      existing.value = val;
      existing.displayValue = disp;
    } else {
      const isBase020 = /^0\.20?mm/i.test(String(d.basePreset || '0.20mm Standard'));
      list.push({
        key, label: cat.label, group: cat.group, groupLabel: cat.groupLabel,
        value: val, displayValue: disp,
        defaultValue: isBase020 && cat.defaultValue ? formatPreviewParamVal(key, cat.defaultValue) : '',
      });
    }
    d.diffParams = list;
    d.rawDiffMap = { ...(d.rawDiffMap || {}), [key]: val };
    if (!d.cardStyle.pinnedKeys) d.cardStyle.pinnedKeys = [];
    if (d.cardStyle.pinnedKeys.length < 4 && !d.cardStyle.pinnedKeys.includes(key)) {
      d.cardStyle.pinnedKeys.push(key);
    }
    renderModal();
    return;
  }
  if (act === 'save') {
    // 兜底：若用户在标签框打了字忘了按回车直接点「保存修改」，自动收进标签
    const pendingTagInp = rootEl && rootEl.querySelector('#ws-edit-tag-input');
    if (pendingTagInp && pendingTagInp.value.trim()) {
      const merged = addTagTokens(d.tags, pendingTagInp.value);
      d.tags = merged.tags;
    }
    if (!String(d.name || '').trim()) { emitToast('warn', '请填写卡片名称'); return; }
    if (d.kind === 'benchmark' && !d.modelFile) { emitToast('warn', '请先选择测试件 3MF 文件'); return; }
    await runLocked(async () => {
      if (ws.modal.isEdit && ws.modal.editId) {
        await api.workshopUpdate(ws.modal.editId, d);
        emitToast('success', '卡片已保存');
      } else {
        await api.workshopCreate(d);
        emitToast('success', '卡片已创建');
      }
      ws.modal = null;
      renderModal();
      await loadLocal();
    });
  }
}

/** 统一落盘所有待提交的本地删卡（6 秒无新删卡后自动一次性提交，避免频繁全量刷库） */
async function flushPendingLocalDeletes() {
  if (pendingDeleteFlushTimer) {
    clearTimeout(pendingDeleteFlushTimer);
    pendingDeleteFlushTimer = null;
  }
  if (!pendingLocalDeletes.size) return;
  const batch = Array.from(pendingLocalDeletes.entries());
  pendingLocalDeletes.clear();
  for (const [id, entry] of batch) {
    try {
      await api.workshopRemove(id);
      ws.items = ws.items.filter((x) => String(x.id) !== id);
      if (entry.card && entry.card.cloudId) ws.localCloudIds.delete(String(entry.card.cloudId));
      ws.stats.total = Math.max(0, (Number(ws.stats.total) || 0) - 1);
      if (entry.card && entry.card.kind && Object.prototype.hasOwnProperty.call(ws.stats, entry.card.kind)) {
        ws.stats[entry.card.kind] = Math.max(0, (Number(ws.stats[entry.card.kind]) || 0) - 1);
      }
    } catch (_) {}
  }
  if (isWorkshopOpen()) {
    if (ws.tab === 'local' && !(dragCtrl && dragCtrl.isDragging())) loadLocal();
    else renderShellControls();
  }
}

/**
 * 本地卡即时软删除（支持单张与批量；拖拽、悬停垃圾桶、右键、批量删除全部走这里）：
 * 零二次确认弹窗 + 60fps FLIP 平滑补位 + 合并为单条动态计数撤销 Toast（6 秒内随时一键全部撤销）。
 */
function scheduleLocalDeleteWithUndo(cardOrList, { flip = true } = {}) {
  const list = Array.isArray(cardOrList) ? cardOrList : [cardOrList];
  const addedIds = [];
  for (const card of list) {
    if (!card || card.id == null) continue;
    const id = String(card.id);
    if (pendingLocalDeletes.has(id)) continue;
    pendingLocalDeletes.set(id, { card });
    ws.selectedIds.delete(id);
    addedIds.push(id);
  }
  if (!addedIds.length) return;

  if (ws.modal && ws.modal.type === 'detail' && ws.modal.card && addedIds.includes(String(ws.modal.card.id))) {
    ws.modal = null;
    renderModal();
  }

  // 重置 6 秒窗口，连续删多张时第一张也不会在途中提前失去撤销机会
  if (pendingDeleteFlushTimer) clearTimeout(pendingDeleteFlushTimer);
  pendingDeleteFlushTimer = setTimeout(() => { flushPendingLocalDeletes().catch(() => {}); }, 6000);

  renderShellControls();
  if (flip && ws.tab === 'local') removeCardsWithFlip(addedIds);
  else renderBody();

  const totalPending = pendingLocalDeletes.size;
  const firstEntry = pendingLocalDeletes.values().next().value;
  const firstCard = firstEntry && firstEntry.card;
  const hasCloudCopy = Array.from(pendingLocalDeletes.values()).some((e) => e && e.card && e.card.cloudId);
  const msg = totalPending === 1 && firstCard
    ? ('已销毁本地卡片「' + firstCard.name + '」' + (firstCard.cloudId ? '（云端副本保留，如需删云端请到「我的上传」）' : ''))
    : ('已销毁 ' + totalPending + ' 张本地卡片' + (hasCloudCopy ? '（已上传云端副本保留）' : ''));

  emitToast('info', msg, {
    duration: 6000,
    replaceKey: 'ws-local-delete',
    actionLabel: totalPending > 1 ? '撤销全部' : '撤销',
    action: () => {
      const restoredCount = pendingLocalDeletes.size;
      if (!restoredCount) return;
      if (pendingDeleteFlushTimer) { clearTimeout(pendingDeleteFlushTimer); pendingDeleteFlushTimer = null; }
      const firstName = restoredCount === 1 && firstCard ? firstCard.name : '';
      pendingLocalDeletes.clear();
      renderShellControls();
      renderBody();
      emitToast('success', restoredCount === 1 && firstName
        ? ('已撤销删除「' + firstName + '」')
        : ('已恢复 ' + restoredCount + ' 张本地卡片'), { replaceKey: 'ws-local-delete' });
    },
  });
}

async function handleBatchDelete() {
  if (!canSelectTab() || !ws.selectedIds.size) return;
  const visible = currentVisibleList();
  const picked = visible.filter((c) => ws.selectedIds.has(String(c.id)));
  if (!picked.length) { clearSelection(); return; }

  if (ws.tab === 'local') {
    clearSelection();
    scheduleLocalDeleteWithUndo(picked, { flip: true });
    return;
  }

  // 「我的上传」云端批量删除：合并为一次二次确认弹窗
  const yes = await confirmDialog({
    title: '批量从云端删除预设',
    message: '确定从打印工坊云端与官网删除选中的 ' + picked.length + ' 张卡片吗？',
    detail: '删除后其他工匠将无法在云端广场和官网看到这些卡片；你本地的备份卡片仍会保留。',
    danger: true,
    confirmText: '确认删除 (' + picked.length + ')',
  });
  if (!yes) return;

  await runLocked(async () => {
    const removedIds = [];
    let okCount = 0;
    for (const card of picked) {
      const cid = String(card.cloudId || card.id || '');
      if (!cid) continue;
      try {
        const r = await api.workshopCloudDeleteOwn(cid);
        if (r && r.ok) {
          okCount++;
          removedIds.push(String(card.id));
          ws.mineItems = ws.mineItems.filter((x) => String(x.cloudId || x.id) !== cid);
          ws.cloudItems = ws.cloudItems.filter((x) => String(x.cloudId || x.id) !== cid);
          ws.myCloudIds.delete(cid);
          ws.selectedIds.delete(String(card.id));
        }
      } catch (_) {}
    }
    if (okCount > 0) {
      emitToast('success', '已从云端删除 ' + okCount + ' 张卡片');
      renderShellControls();
      removeCardsWithFlip(removedIds);
      loadLocal().catch(() => {});
    }
  });
}

function buildCardContextMenuItems(card) {
  const isCloud = ws.tab === 'cloud';
  const isMine = ws.tab === 'mine';
  const idStr = String(card.id);
  const inBatch = canSelectTab() && ws.selectedIds.size > 1 && ws.selectedIds.has(idStr);

  if (isMine) {
    return [
      { label: '查看详情', icon: 'i-eye', action: () => { ws.modal = { type: 'detail', card, isCloud: true, isMine: true }; renderModal(); } },
      { label: '在官网查看', icon: 'i-globe', action: () => handleCardAction('open-web-card', card.id) },
      { label: ws.selectedIds.has(idStr) ? '取消勾选此卡片' : '多选此卡片', icon: 'i-check-circle', action: () => toggleCardSelection(idStr) },
      { divider: true },
      inBatch
        ? { label: '批量从云端删除已选 ' + ws.selectedIds.size + ' 张', icon: 'i-trash', danger: true, action: () => handleBatchDelete() }
        : { label: '从云端删除', icon: 'i-trash', danger: true, action: () => deleteOwnCloudCard(card, { skipConfirm: false }) },
    ];
  }

  if (isCloud) {
    const cid = String(card.cloudId || card.id || '');
    const downloaded = ws.localCloudIds.has(cid);
    const isMyCloud = !!(card.isMine || ws.myCloudIds.has(cid));
    const items = [
      { label: downloaded ? '已在我的工坊' : '下载保存到本地工坊', icon: downloaded ? 'i-check' : 'i-download', action: () => handleCardAction('download', card.id) },
      { label: '查看详情', icon: 'i-eye', action: () => { ws.modal = { type: 'detail', card, isCloud: true, isMine: false }; renderModal(); } },
      { label: '在官网查看', icon: 'i-globe', action: () => handleCardAction('open-web-card', card.id) },
    ];
    if (isMyCloud) {
      items.push({ divider: true }, { label: '从云端删除我上传的预设', icon: 'i-trash', danger: true, action: () => deleteOwnCloudCard(card, { skipConfirm: false }) });
    }
    if (ws.adminSecret) {
      items.push({ divider: true }, { label: '管理员彻底删除', icon: 'i-trash', danger: true, action: () => handleCardAction('admin-delete', card.id) });
    }
    return items;
  }

  // 本地「我的工坊」右键菜单
  const items = [];
  if (card.kind === 'preset') {
    items.push(
      { label: '导入参数到 3MF 模型', icon: 'i-download', tone: 'blue', action: () => handleCardAction('apply-to-3mf', card.id) },
      { label: '导出切片预设 JSON', icon: 'i-sliders', action: () => handleCardAction('export-json', card.id) },
    );
  } else if (card.kind === 'filament') {
    items.push(
      { label: '导入耗材预设到 3MF 模型', icon: 'i-download', tone: 'rose', action: () => handleCardAction('apply-filament-to-3mf', card.id) },
      { label: '一键导入耗材管理', icon: 'i-box', action: () => handleCardAction('to-filaments', card.id) },
    );
  } else {
    items.push(
      { label: '用切片软件打开 3MF', icon: 'i-printer', action: () => handleCardAction('open-slicer', card.id) },
    );
  }
  items.push(
    { divider: true },
    { label: '编辑与改样式', icon: 'i-edit', action: () => handleCardAction('edit', card.id) },
    { label: card.cloudId ? '同步更新到云端广场' : '上传到云端广场', icon: 'i-upload', action: () => handleCardAction('publish', card.id) },
    { label: '导出 .pscard 分享包', icon: 'i-copy', action: () => handleCardAction('export-pkg', card.id) },
    { label: ws.selectedIds.has(idStr) ? '取消勾选此卡片' : '多选此卡片', icon: 'i-check-circle', action: () => toggleCardSelection(idStr) },
    { divider: true },
    inBatch
      ? { label: '批量删除已选 ' + ws.selectedIds.size + ' 张卡片', icon: 'i-trash', danger: true, action: () => handleBatchDelete() }
      : { label: '删除卡片', icon: 'i-trash', danger: true, action: () => scheduleLocalDeleteWithUndo(card, { flip: true }) },
  );
  return items;
}

function onRootContextMenu(e) {
  if (!isWorkshopOpen() || ws.modal || ws.picker) return;
  if (dragCtrl && dragCtrl.isDragging()) return;
  const t = e.target;
  const cardEl = t && t.closest ? t.closest('.ws-card[data-ws-card]') : null;
  if (!cardEl) return;
  e.preventDefault();
  e.stopPropagation();
  const id = cardEl.dataset.wsCard;
  const pool = ws.tab === 'cloud' ? ws.cloudItems : (ws.tab === 'mine' ? ws.mineItems : ws.items);
  const card = pool.find((c) => String(c.id) === String(id));
  if (!card) return;
  openMenu(e.clientX, e.clientY, buildCardContextMenuItems(card));
}

function onWindowKeyDown(e) {
  if (!isWorkshopOpen() || ws.modal || ws.picker || isWorkshopTutorialOpen()) return;
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
  const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
  if (inInput) return;

  if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A') && canSelectTab()) {
    const visible = currentVisibleList();
    if (!visible.length) return;
    e.preventDefault();
    ws.selectedIds = new Set(visible.map((c) => String(c.id)));
    ws.lastSelectedId = String(visible[visible.length - 1].id);
    syncSelectionUi();
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && canSelectTab() && ws.selectedIds.size > 0) {
    e.preventDefault();
    handleBatchDelete().catch(() => {});
  }
}

async function deleteOwnCloudCard(card, { skipConfirm = false } = {}) {
  const cid = String(card.cloudId || card.id || '');
  if (!cid) return;
  if (!skipConfirm) {
    const yes = await confirmDialog({
      title: '从云端删除我上传的预设',
      message: '确定从打印工坊云端与官网删除「' + card.name + '」吗？',
      detail: '删除后其他工匠将无法在云端广场和官网看到此卡片；你本地的备份卡片仍会保留。',
      danger: true,
      confirmText: '确认删除',
    });
    if (!yes) return;
  }
  await runLocked(async () => {
    const r = await api.workshopCloudDeleteOwn(cid);
    if (r && r.ok) {
      ws.mineItems = ws.mineItems.filter((x) => String(x.cloudId || x.id) !== cid);
      ws.cloudItems = ws.cloudItems.filter((x) => String(x.cloudId || x.id) !== cid);
      ws.myCloudIds.delete(cid);
      if (ws.modal && ws.modal.type === 'detail') { ws.modal = null; renderModal(); }
      emitToast('success', '已从云端打印工坊删除「' + card.name + '」');
      renderShellControls();
      renderBody();
      loadLocal().catch(() => {});
    }
  });
}

async function handleCardAction(act, id) {
  const isCloud = ws.tab === 'cloud';
  const isMine = ws.tab === 'mine';
  const pool = isCloud ? ws.cloudItems : (isMine ? ws.mineItems : ws.items);
  const card = pool.find((c) => String(c.id) === String(id));
  if (!card) return;

  if (act === 'open-web-card') {
    const base = (ws.cloudStatus && ws.cloudStatus.websiteUrl) || 'https://printshelf-dn4.pages.dev';
    const cid = encodeURIComponent(String(card.cloudId || card.id));
    api.openExternal(base.replace(/\/+$/, '') + '/#/card/' + cid).catch(() => {});
    return;
  }
  if (act === 'delete-own-cloud') {
    await deleteOwnCloudCard(card, { skipConfirm: false });
    return;
  }
  if (act === 'edit') { openEditModal(card); return; }
  if (act === 'delete') {
    scheduleLocalDeleteWithUndo(card, { flip: true });
    return;
  }
  if (act === 'open-slicer') {
    await api.workshopOpenBenchmark(card.id);
    emitToast('info', '正在用切片软件打开测试件…');
    return;
  }
  if (act === 'to-filaments') {
    await runLocked(async () => {
      await api.workshopImportToFilaments(card.id);
      emitToast('success', '已导入「耗材管理」，可用于模型成本计算');
    });
    return;
  }
  if (act === 'export-json') {
    const r = await api.workshopExportPresetJson(card.id);
    if (r && r.ok) emitToast('success', '已导出切片预设 JSON，可在 Bambu/Orca 中导入');
    return;
  }
  if (act === 'apply-to-3mf') {
    if (!card.diffParams || !card.diffParams.length) {
      emitToast('warn', '该参数卡还没有可导入的修改参数，请先编辑添加');
      return;
    }
    openLibrary3mfPicker('apply-preset', card);
    return;
  }
  if (act === 'apply-filament-to-3mf') {
    openLibrary3mfPicker('apply-filament', card);
    return;
  }
  if (act === 'copy-params') {
    const lines = [
      `【${card.name}】基于 ${card.basePreset || '0.20mm Standard'}（喷嘴 ${card.nozzleDiameter || '0.4'}mm）`,
      ...(card.diffParams || []).map((p) => `- ${p.label}：${p.displayValue || formatPreviewParamVal(p.key, p.value)}`),
    ];
    try { await navigator.clipboard.writeText(lines.join('\n')); emitToast('success', '已复制修改参数清单'); }
    catch (_) { emitToast('warn', '复制失败'); }
    return;
  }
  if (act === 'export-pkg') {
    const r = await api.workshopExportPackage(card.id);
    if (r && r.ok) emitToast('success', '已导出 .pscard.zip 分享包');
    return;
  }
  if (act === 'publish') {
    if (!ws.cloudStatus.configured) {
      emitToast('warn', '官方云端打印工坊尚未配置上线地址');
      return;
    }
    const initTags = Array.isArray(card.tags) && card.tags.length
      ? card.tags.slice(0, 6)
      : [tagsForKind(card.kind)[0]].filter(Boolean);
    ws.modal = {
      type: 'publish',
      card,
      tags: initTags,
      draftId: ws.authorProfile.nickname || '',
    };
    renderModal();
    return;
  }
  if (act === 'download') {
    const cid = String(card.cloudId || card.id || '');
    if (ws.localCloudIds.has(cid)) {
      emitToast('info', '该卡片已保存在「我的工坊」中');
      return;
    }
    if (!hasPlayerId()) {
      ws.modal = {
        type: 'identity',
        reason: '下载云端卡片前，请先设置你的工匠ID（类似身份证，设置一次即可永久使用）。',
        afterSave: () => handleCardAction('download', card.id),
      };
      renderModal();
      return;
    }
    await runLocked(async () => {
      const saved = await api.workshopCloudDownload(card);
      if (saved) {
        ws.localCloudIds.add(cid);
        card.downloads = (card.downloads || 0) + (saved.alreadyDownloaded ? 0 : 1);
        emitToast('success', saved.alreadyDownloaded ? '该卡片已在「我的工坊」中' : '已下载保存到「我的工坊」');
        renderBody();
        if (ws.modal && ws.modal.type === 'detail') renderModal();
      }
    });
    return;
  }
  if (act === 'vote-up' || act === 'vote-down') {
    const cid = String(card.cloudId || card.id || '');
    const want = act === 'vote-up' ? 1 : -1;
    const cur = Number(ws.votes[cid] || 0);
    const nextVote = cur === want ? 0 : want;
    await runLocked(async () => {
      const res = await api.workshopCloudVote(cid, nextVote);
      if (res && res.ok) {
        card.likes = res.likes;
        card.dislikes = res.dislikes;
        if (res.myVote) ws.votes[cid] = res.myVote;
        else delete ws.votes[cid];
        saveVotesMap(ws.votes);
        renderBody();
        if (ws.modal && ws.modal.type === 'detail') renderModal();
      }
    });
    return;
  }
  if (act === 'admin-hide' || act === 'admin-delete') {
    if (!ws.adminSecret) {
      ws.modal = { type: 'admin' };
      renderModal();
      return;
    }
    const isDel = act === 'admin-delete';
    const yes = await confirmDialog({
      title: isDel ? '管理员彻底删除卡片' : '管理员下架卡片',
      message: (isDel ? '确定彻底删除云端卡片「' : '确定下架隐藏云端卡片「') + card.name + '」吗？',
      detail: isDel ? '删除后不可恢复，所有工匠和官网将立即看不到此卡片。' : '下架后广场和官网将立即隐藏此卡片。',
      danger: isDel,
      confirmText: isDel ? '彻底删除' : '确认下架',
    });
    if (!yes) return;
    await runLocked(async () => {
      const r = await api.workshopCloudAdminManage(card.cloudId || card.id, isDel ? 'delete' : 'hide', ws.adminSecret);
      if (r && r.ok) {
        emitToast('success', isDel ? '已彻底删除该云端卡片' : '已下架该云端卡片');
        if (ws.modal && ws.modal.type === 'detail') { ws.modal = null; renderModal(); }
        await loadCloud({ append: false });
      }
    });
    return;
  }
  if (act === 'report') {
    await runLocked(async () => {
      await api.workshopCloudReport(card.cloudId || card.id, '用户反馈异常内容');
      emitToast('info', '已提交反馈');
    });
  }
}

/* ==================== 事件委托 & Ctrl+V 粘贴截图 ==================== */

function onRootClick(e) {
  if (dragCtrl && dragCtrl.shouldSuppressClick()) return;
  const t = e.target;
  if (!t || !t.closest) return;

  if (t.dataset && t.dataset.wsPickerCloseBg === '1') {
    if (backdropDownTarget === t) closeLibrary3mfPicker();
    return;
  }
  if (t.closest('[data-ws-picker-close]')) { closeLibrary3mfPicker(); return; }

  const pickCard = t.closest('[data-ws-pick-idx]');
  if (pickCard && ws.picker) {
    const m = ws.picker.items[Number(pickCard.dataset.wsPickIdx)];
    if (m && m.path) applySelected3mfPath(m.path).catch(() => {});
    return;
  }
  if (t.closest('[data-ws-pick-more]') && ws.picker) {
    queryPickerModels({ append: true });
    return;
  }
  if (t.closest('[data-ws-pick-external]') && ws.picker) {
    api.workshopPick3mf().then((p) => {
      if (p) return applySelected3mfPath(p);
    }).catch(() => {});
    return;
  }

  if (t.dataset && t.dataset.wsCloseBg === '1') {
    if (backdropDownTarget === t) { ws.modal = null; renderModal(); }
    return;
  }
  if (t.closest('[data-ws-close]')) { ws.modal = null; renderModal(); return; }

  const urlBtn = t.closest('[data-ws-open-url]');
  if (urlBtn) { api.openExternal(urlBtn.dataset.wsOpenUrl).catch(() => {}); return; }

  const tabEl = t.closest('[data-ws-tab]');
  if (tabEl) {
    const next = tabEl.dataset.wsTab;
    if (ws.tab !== next) {
      ws.tab = next;
      ws.sort = (next === 'cloud' || next === 'mine') ? 'latest' : 'updated';
      clearSelection();
      reloadActiveTab();
    }
    return;
  }

  const batchBtn = t.closest('[data-ws-batch]');
  if (batchBtn) {
    const op = batchBtn.dataset.wsBatch;
    if (op === 'clear') { clearSelection(); return; }
    if (op === 'toggle-all') {
      const visible = currentVisibleList();
      if (visible.length && ws.selectedIds.size === visible.length) {
        clearSelection();
      } else {
        ws.selectedIds = new Set(visible.map((c) => String(c.id)));
        ws.lastSelectedId = visible.length ? String(visible[visible.length - 1].id) : null;
        syncSelectionUi();
      }
      return;
    }
    if (op === 'delete') { handleBatchDelete().catch(() => {}); return; }
  }

  const chkBtn = t.closest('[data-ws-check]');
  if (chkBtn) {
    e.stopPropagation();
    toggleCardSelection(chkBtn.dataset.wsCheck, { shiftKey: e.shiftKey });
    return;
  }

  const kindEl = t.closest('[data-ws-kind]');
  if (kindEl) {
    ws.kind = kindEl.dataset.wsKind;
    ws.tag = '';
    reloadActiveTab();
    return;
  }

  const filterTagEl = t.closest('[data-ws-filter-tag]');
  if (filterTagEl) {
    ws.tag = filterTagEl.dataset.wsFilterTag || '';
    reloadActiveTab();
    return;
  }

  const createBtn = t.closest('[data-ws-create]');
  if (createBtn) { openCreateModal(createBtn.dataset.wsCreate); return; }

  const openEl = t.closest('[data-ws-open]');
  if (openEl) {
    const op = openEl.dataset.wsOpen;
    if (op === 'identity') {
      const returnPub = (ws.modal && ws.modal.type === 'publish')
        ? { card: ws.modal.card, tags: Array.isArray(ws.modal.tags) ? ws.modal.tags.slice() : [] }
        : null;
      ws.modal = {
        type: 'identity',
        draftId: ws.authorProfile.nickname || '',
        afterSave: returnPub ? () => {
          ws.modal = { type: 'publish', card: returnPub.card, tags: returnPub.tags, draftId: ws.authorProfile.nickname || '' };
          renderModal();
        } : null,
      };
      renderModal();
      return;
    }
    if (op === 'tutorial') {
      launchWorkshopTutorial({ manual: true });
      return;
    }
    if (op === 'website') {
      if (e.shiftKey) { openCloudConfigModal(); return; }
      const url = (ws.cloudStatus && ws.cloudStatus.websiteUrl) || 'https://printshelf-dn4.pages.dev';
      api.openExternal(url).catch(() => {});
      return;
    }
    if (op === 'admin') {
      ws.modal = { type: 'admin' };
      renderModal();
      return;
    }
    if (op === 'cloud-cfg') { openCloudConfigModal(); return; }
    if (op === 'cloud-reload') { loadCloud({ append: false }); return; }
    if (op === 'mine-reload') { loadMine({ silent: false }); return; }
    if (op === 'cloud-more') { loadCloud({ append: true }); return; }
    if (op === 'import-pkg') {
      api.workshopImportPackage().then((c) => {
        if (c) { emitToast('success', '已导入卡片「' + c.name + '」'); ws.tab = 'local'; loadLocal(); }
      }).catch(() => {});
      return;
    }
  }

  const idAct = t.closest('[data-ws-id-act]');
  if (idAct && ws.modal && ws.modal.type === 'identity') {
    const raw = (rootEl.querySelector('#ws-id-input') || {}).value || '';
    const chk = validatePlayerIdLocal(raw);
    if (!chk.ok) {
      ws.modal.draftId = raw;
      ws.modal.error = chk.error;
      renderModal();
      return;
    }
    const existingId = String((ws.authorProfile && ws.authorProfile.nickname) || '').trim();
    const afterSave = ws.modal.afterSave;
    if (existingId && chk.id === existingId) {
      ws.modal = null;
      renderModal();
      if (typeof afterSave === 'function') Promise.resolve(afterSave()).catch(() => {});
      return;
    }
    let savedOk = false;
    runLocked(async () => {
      const prof = await api.workshopSetProfile(chk.id);
      ws.authorProfile = prof;
      ws.modal = null;
      savedOk = true;
      renderShellControls();
      renderModal();
      emitToast('success', '工匠ID「' + prof.nickname + '」已生效！');
      if (ws.tab === 'mine') loadMine({ silent: true }).catch(() => {});
    }).then(async () => {
      // 在 runLocked 释放 ws.busy 后再执行回调，避免下载/导入内部再次 runLocked 发生死锁
      if (savedOk && typeof afterSave === 'function') await afterSave();
    }).catch((err) => {
      if (!savedOk && ws.modal && ws.modal.type === 'identity') {
        ws.modal.draftId = raw;
        ws.modal.error = (err && err.message) || '设置失败';
        renderModal();
      }
    });
    return;
  }

  const pubTagBtn = t.closest('[data-ws-pub-tag]');
  if (pubTagBtn && ws.modal && ws.modal.type === 'publish') {
    const tg = pubTagBtn.dataset.wsPubTag;
    let arr = Array.isArray(ws.modal.tags) ? ws.modal.tags.slice() : [];
    const pendingPub = rootEl.querySelector('#ws-pub-custom-tag');
    if (pendingPub && pendingPub.value.trim()) {
      arr = addTagTokens(arr, pendingPub.value).tags;
    }
    const idx = arr.indexOf(tg);
    if (idx >= 0) arr.splice(idx, 1);
    else if (arr.length < MAX_CARD_TAGS) arr.push(tg);
    else emitToast('info', '每张卡片最多选择 ' + MAX_CARD_TAGS + ' 个 TAG');
    ws.modal.tags = arr;
    const idInput = rootEl.querySelector('#ws-pub-id-input');
    if (idInput) ws.modal.draftId = idInput.value;
    renderModal();
    return;
  }

  const pubAct = t.closest('[data-ws-pub-act]');
  if (pubAct && ws.modal && ws.modal.type === 'publish') {
    const op = pubAct.dataset.wsPubAct;
    if (op === 'add-tag') {
      const inp = rootEl.querySelector('#ws-pub-custom-tag');
      const val = inp ? inp.value.trim().slice(0, 16) : '';
      if (!val) return;
      const arr = Array.isArray(ws.modal.tags) ? ws.modal.tags.slice() : [];
      if (!arr.includes(val)) {
        if (arr.length >= 6) { emitToast('info', '每张卡片最多选择 6 个 TAG'); return; }
        arr.push(val);
      }
      ws.modal.tags = arr;
      const idInput = rootEl.querySelector('#ws-pub-id-input');
      if (idInput) ws.modal.draftId = idInput.value;
      renderModal();
      return;
    }
    if (op === 'confirm') {
      const card = ws.modal.card;
      const pendingPubTag = rootEl && rootEl.querySelector('#ws-pub-custom-tag');
      if (pendingPubTag && pendingPubTag.value.trim()) {
        ws.modal.tags = addTagTokens(ws.modal.tags, pendingPubTag.value).tags;
      }
      const tags = Array.isArray(ws.modal.tags) ? ws.modal.tags.filter(Boolean).slice(0, MAX_CARD_TAGS) : [];
      if (!tags.length) { emitToast('warn', '请至少选择 1 个 TAG 标签再发布'); return; }
      const idInput = rootEl.querySelector('#ws-pub-id-input');
      const needSetId = !hasPlayerId();
      const inputId = idInput ? idInput.value.trim() : (ws.authorProfile.nickname || '');
      if (needSetId) {
        const chk = validatePlayerIdLocal(inputId);
        if (!chk.ok) { emitToast('warn', chk.error); return; }
      }
      runLocked(async () => {
        if (needSetId) {
          ws.authorProfile = await api.workshopSetProfile(inputId);
          renderShellControls();
        }
        await api.workshopUpdate(card.id, { tags, author: ws.authorProfile.nickname });
        const r = await api.workshopCloudPublish(card.id);
        if (r && r.ok) {
          ws.modal = null;
          renderModal();
          emitToast('success', r.updated ? '已同步更新到打印工坊！' : '已成功发布到打印工坊与官网！');
          await loadLocal();
          loadMine({ silent: true }).catch(() => {});
        }
      }).catch(() => {});
      return;
    }
  }

  const tagBox = t.closest('[data-ws-tag-box]');
  if (tagBox && !t.closest('button')) {
    const inp = tagBox.querySelector('input');
    if (inp) inp.focus();
    return;
  }

  const editTagBtn = t.closest('[data-ws-edit-tag]');
  if (editTagBtn && ws.modal && ws.modal.type === 'edit') {
    const tg = editTagBtn.dataset.wsEditTag;
    let arr = Array.isArray(ws.modal.draft.tags) ? ws.modal.draft.tags.slice() : [];
    const pendingEdit = rootEl.querySelector('#ws-edit-tag-input');
    if (pendingEdit && pendingEdit.value.trim()) {
      arr = addTagTokens(arr, pendingEdit.value).tags;
    }
    const idx = arr.indexOf(tg);
    if (idx >= 0) arr.splice(idx, 1);
    else if (arr.length < MAX_CARD_TAGS) arr.push(tg);
    else emitToast('info', '每张卡片最多选择 ' + MAX_CARD_TAGS + ' 个 TAG');
    ws.modal.draft.tags = arr;
    renderModal();
    return;
  }

  const adminAct = t.closest('[data-ws-admin-act]');
  if (adminAct && ws.modal && ws.modal.type === 'admin') {
    const op = adminAct.dataset.wsAdminAct;
    if (op === 'lock') {
      ws.adminSecret = '';
      ws.modal = null;
      renderShellControls();
      renderBody();
      renderModal();
      emitToast('info', '已退出管理员模式');
      return;
    }
    if (op === 'verify') {
      const sec = ((rootEl.querySelector('#ws-admin-secret') || {}).value || '').trim();
      if (!sec) { emitToast('warn', '请输入管理员口令'); return; }
      runLocked(async () => {
        const res = await api.workshopCloudAdminVerify(sec);
        if (res && res.ok) {
          ws.adminSecret = sec;
          ws.modal = null;
          renderShellControls();
          renderBody();
          renderModal();
          emitToast('success', '管理员模式已解锁，可直接删除/下架云端卡片');
        } else {
          emitToast('error', '管理员口令不正确');
        }
      }).catch(() => {});
      return;
    }
  }

  const draftKind = t.closest('[data-ws-draft-kind]');
  if (draftKind && ws.modal && ws.modal.type === 'edit') {
    const prev = ws.modal.draft || {};
    const fresh = makeEmptyDraft(draftKind.dataset.wsDraftKind);
    fresh.name = prev.name || '';
    fresh.author = prev.author || fresh.author;
    fresh.tags = Array.isArray(prev.tags) ? prev.tags.slice(0, 6) : [];
    fresh.note = prev.note || '';
    fresh.image = prev.image || null;
    fresh.compareImage = prev.compareImage || null;
    if (prev.cardStyle && typeof prev.cardStyle === 'object') {
      fresh.cardStyle = { ...fresh.cardStyle, ...prev.cardStyle, pinnedKeys: [] };
    }
    ws.modal.draft = fresh;
    ws.modal.extractedFilaments = null;
    renderModal();
    return;
  }

  const slicerFilBtn = t.closest('[data-ws-slicer-fil]');
  if (slicerFilBtn && ws.modal && ws.modal.type === 'edit' && Array.isArray(ws.modal.slicerFilaments)) {
    const idx = Number(slicerFilBtn.dataset.wsSlicerFil);
    const sf = ws.modal.slicerFilaments[idx];
    if (sf) {
      ws.modal.selectedSlicerFil = idx;
      applyFilamentSlotToDraft(ws.modal.draft, sf, true);
      emitToast('success', '已导入 ' + sf.slicer + ' 预设「' + sf.name + '」（含完整底层参数）');
      renderModal();
    }
    return;
  }

  const filSlot = t.closest('[data-ws-fil-slot]');
  if (filSlot && ws.modal && ws.modal.type === 'edit' && Array.isArray(ws.modal.extractedFilaments)) {
    const idx = Number(filSlot.dataset.wsFilSlot);
    const f = ws.modal.extractedFilaments[idx];
    if (f) {
      ws.modal.selectedFilSlot = idx;
      applyFilamentSlotToDraft(ws.modal.draft, f, true);
      renderModal();
    }
    return;
  }

  const draftAct = t.closest('[data-ws-draft-act]');
  if (draftAct) { handleDraftAction(draftAct.dataset.wsDraftAct).catch(() => {}); return; }

  const layoutBtn = t.closest('[data-ws-layout]');
  if (layoutBtn && ws.modal && ws.modal.type === 'edit') {
    ws.modal.draft.cardStyle.layout = layoutBtn.dataset.wsLayout;
    renderModal();
    return;
  }

  const fitBtn = t.closest('[data-ws-cover-fit]');
  if (fitBtn && ws.modal && ws.modal.type === 'edit') {
    const d = ws.modal.draft;
    d.cardStyle.coverFit = fitBtn.dataset.wsCoverFit === 'contain' ? 'contain' : 'cover';
    syncLiveCoverDom(coverFrameOf(d.cardStyle));
    return;
  }

  const resetCoverBtn = t.closest('[data-ws-cover-reset]');
  if (resetCoverBtn && ws.modal && ws.modal.type === 'edit') {
    const d = ws.modal.draft;
    resetCoverFrame(d.cardStyle, { resetFit: true });
    syncLiveCoverDom(coverFrameOf(d.cardStyle));
    return;
  }

  const swBtn = t.closest('[data-ws-accent]');
  if (swBtn && ws.modal && ws.modal.type === 'edit') {
    ws.modal.draft.cardStyle.accent = swBtn.dataset.wsAccent;
    renderModal();
    return;
  }

  const pinBtn = t.closest('[data-ws-pin]');
  if (pinBtn && ws.modal && ws.modal.type === 'edit') {
    const key = pinBtn.dataset.wsPin;
    const arr = Array.isArray(ws.modal.draft.cardStyle.pinnedKeys) ? ws.modal.draft.cardStyle.pinnedKeys.slice() : [];
    const idx = arr.indexOf(key);
    if (idx >= 0) arr.splice(idx, 1);
    else if (arr.length < 4) arr.push(key);
    else emitToast('info', '卡片正面最多固定 4 项亮点参数');
    ws.modal.draft.cardStyle.pinnedKeys = arr;
    renderModal();
    return;
  }

  const rmDiff = t.closest('[data-ws-rm-diff]');
  if (rmDiff && ws.modal && ws.modal.type === 'edit') {
    const i = Number(rmDiff.dataset.wsRmDiff);
    const list = ws.modal.draft.diffParams || [];
    const removed = list.splice(i, 1)[0];
    if (removed && ws.modal.draft.rawDiffMap) delete ws.modal.draft.rawDiffMap[removed.key];
    if (removed && ws.modal.draft.cardStyle && Array.isArray(ws.modal.draft.cardStyle.pinnedKeys)) {
      ws.modal.draft.cardStyle.pinnedKeys = ws.modal.draft.cardStyle.pinnedKeys.filter((k) => k !== removed.key);
    }
    renderModal();
    return;
  }

  const cloudAct = t.closest('[data-ws-cloud-act]');
  if (cloudAct && ws.modal && ws.modal.type === 'cloud') {
    const op = cloudAct.dataset.wsCloudAct;
    if (op === 'copy-sql') {
      const sql = (ws.modal.cfg && ws.modal.cfg.schemaSql) || '';
      if (!sql) { emitToast('warn', '未找到建表 SQL'); return; }
      navigator.clipboard.writeText(sql)
        .then(() => emitToast('success', '已复制免费 Supabase 建表 SQL'))
        .catch(() => emitToast('warn', '复制失败'));
      return;
    }
    const url = (rootEl.querySelector('#ws-cloud-url') || {}).value || '';
    const key = (rootEl.querySelector('#ws-cloud-key') || {}).value || '';
    const nick = (rootEl.querySelector('#ws-cloud-nick') || {}).value || '';
    if (op === 'save') {
      const nextNick = nick.trim();
      const curNick = String((ws.authorProfile && ws.authorProfile.nickname) || '').trim();
      const shouldSetNick = !!nextNick && nextNick !== curNick;
      runLocked(async () => {
        // 先保存节点地址，再向新节点认领工匠ID
        const cfg = await api.workshopCloudConfig({ cloudUrl: url.trim(), cloudAnonKey: key.trim() });
        ws.cloudStatus = cfg.status;
        if (shouldSetNick) {
          ws.authorProfile = await api.workshopSetProfile(nextNick);
        }
        ws.modal = null;
        renderModal();
        emitToast('success', '云端广场配置已保存');
        reloadActiveTab();
      }).catch(() => {});
      return;
    }
    if (op === 'test') {
      api.workshopCloudConfig({ cloudUrl: url.trim(), cloudAnonKey: key.trim() })
        .then(() => api.workshopCloudTest())
        .then(() => emitToast('success', '连接免费 Supabase 云端广场成功！'))
        .catch(() => {});
      return;
    }
  }

  const actBtn = t.closest('[data-ws-act]');
  if (actBtn) {
    e.stopPropagation();
    handleCardAction(actBtn.dataset.wsAct, actBtn.dataset.id).catch(() => {});
    return;
  }

  const cardEl = t.closest('[data-ws-card]');
  if (cardEl) {
    const id = cardEl.dataset.wsCard;
    if (canSelectTab() && (ws.selectedIds.size > 0 || e.ctrlKey || e.metaKey || e.shiftKey)) {
      toggleCardSelection(id, { shiftKey: e.shiftKey });
      return;
    }
    const isCloud = ws.tab === 'cloud';
    const isMine = ws.tab === 'mine';
    const pool = isCloud ? ws.cloudItems : (isMine ? ws.mineItems : ws.items);
    const card = pool.find((c) => String(c.id) === String(id));
    if (card) {
      ws.modal = { type: 'detail', card, isCloud: isCloud || isMine, isMine };
      renderModal();
    }
  }
}

let searchTimer = null;
let pickerSearchTimer = null;
function onRootInput(e) {
  const t = e.target;
  if (!t) return;
  if (t.id === 'ws-size-slider') {
    applyCardSize(t.value);
    return;
  }
  if (t.id === 'ws-picker-search' && ws.picker) {
    ws.picker.keyword = t.value;
    clearTimeout(pickerSearchTimer);
    pickerSearchTimer = setTimeout(() => queryPickerModels({ append: false }), 180);
    return;
  }
  if (t.id === 'ws-search') {
    ws.keyword = t.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => reloadActiveTab(), 220);
    return;
  }
  if (ws.modal && ws.modal.type === 'edit') {
    const d = ws.modal.draft;
    if (t.dataset && t.dataset.f) {
      const f = t.dataset.f;
      if (f === 'tagsText') {
        d.tags = t.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 6);
      } else if (f === 'pricePerKg' || f === 'weightG' || f === 'printTimeMin') {
        d[f] = t.value === '' ? null : Number(t.value);
      } else {
        d[f] = t.value;
      }
      updateLivePreviewOnly();
      return;
    }
    if (t.dataset && t.dataset.coverScale) {
      const pct = Math.max(50, Math.min(300, Number(t.value) || 100));
      d.cardStyle.coverScale = Math.round(pct) / 100;
      syncLiveCoverDom(coverFrameOf(d.cardStyle));
      return;
    }
    if (t.dataset && t.dataset.style) {
      d.cardStyle[t.dataset.style] = t.value;
      updateLivePreviewOnly();
      return;
    }
    if (t.dataset && t.dataset.diffIdx != null) {
      const i = Number(t.dataset.diffIdx);
      const item = d.diffParams && d.diffParams[i];
      if (item) {
        item.value = t.value;
        item.displayValue = formatPreviewParamVal(item.key, t.value);
        d.rawDiffMap = { ...(d.rawDiffMap || {}), [item.key]: t.value };
        updateLivePreviewOnly();
      }
    }
  }
}

function onRootChange(e) {
  const t = e.target;
  if (!t) return;
  if (t.id === 'ws-size-slider') {
    saveCardSize(applyCardSize(t.value));
    return;
  }
  if (t.id === 'ws-picker-open-after' && ws.picker) {
    ws.picker.openAfter = !!t.checked;
    return;
  }
  if (t.id === 'ws-picker-slot-scope' && ws.picker) {
    ws.picker.slotScope = t.value === 'all' ? 'all' : 'first';
    return;
  }
  if (t.id === 'ws-add-param-key') {
    const wrap = rootEl && rootEl.querySelector('#ws-add-param-val-wrap');
    if (wrap) wrap.innerHTML = renderAddParamValControl(t.value);
    return;
  }
  if (ws.modal && ws.modal.type === 'edit' && t.dataset && t.dataset.diffIdx != null) {
    const d = ws.modal.draft;
    const item = d.diffParams && d.diffParams[Number(t.dataset.diffIdx)];
    if (item) {
      item.value = t.value;
      item.displayValue = formatPreviewParamVal(item.key, t.value);
      d.rawDiffMap = { ...(d.rawDiffMap || {}), [item.key]: t.value };
      updateLivePreviewOnly();
    }
    return;
  }
  if (t.id === 'ws-sort') {
    ws.sort = t.value;
    reloadActiveTab();
  }
}

/** 编辑器内支持 Ctrl+V 直接粘贴剪贴板截图作为封面（对比版式下已有封面则自动填对比图） */
function onWindowPaste(e) {
  if (!isWorkshopOpen() || !ws.modal || ws.modal.type !== 'edit') return;
  const items = e.clipboardData && e.clipboardData.items;
  if (!items || !items.length) return;
  let imgFile = null;
  for (const it of items) {
    if (it && it.kind === 'file' && /^image\/(png|jpeg|webp)$/i.test(it.type || '')) {
      imgFile = it.getAsFile();
      break;
    }
  }
  if (!imgFile) return;
  if (imgFile.size > 1.4 * 1024 * 1024) {
    emitToast('warn', '粘贴的截图较大（>1.4MB），请改用「上传封面图」选择文件');
    return;
  }
  e.preventDefault();
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const r = await api.workshopSaveImageData(String(reader.result || ''));
      if (r && r.fileName && ws.modal && ws.modal.type === 'edit') {
        const d = ws.modal.draft;
        const useCompare = d.cardStyle && d.cardStyle.layout === 'compare' && !!d.image;
        if (useCompare) d.compareImage = r.fileName;
        else { d.image = r.fileName; resetCoverFrame(d.cardStyle); }
        renderModal();
        emitToast('success', useCompare ? '已粘贴为对比图' : '已粘贴为卡片封面图');
      }
    } catch (_) { /* api 已提示 */ }
  };
  reader.readAsDataURL(imgFile);
}

function onRootKeyDown(e) {
  const t = e.target;
  if (!t || (t.id !== 'ws-edit-tag-input' && t.id !== 'ws-pub-custom-tag')) return;
  if (e.isComposing || e.keyCode === 229) return;

  const isEdit = t.id === 'ws-edit-tag-input';
  if (isEdit && (!ws.modal || ws.modal.type !== 'edit')) return;
  if (!isEdit && (!ws.modal || ws.modal.type !== 'publish')) return;

  if (e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    const raw = t.value;
    if (!raw.trim()) return;
    if (isEdit) {
      const res = addTagTokens(ws.modal.draft.tags, raw);
      if (res.hitLimit) emitToast('info', '每张卡片最多选择 ' + MAX_CARD_TAGS + ' 个 TAG');
      ws.modal.draft.tags = res.tags;
      renderModal();
      const nextInp = rootEl && rootEl.querySelector('#ws-edit-tag-input');
      if (nextInp) nextInp.focus();
    } else {
      const idInput = rootEl.querySelector('#ws-pub-id-input');
      if (idInput) ws.modal.draftId = idInput.value;
      const res = addTagTokens(ws.modal.tags, raw);
      if (res.hitLimit) emitToast('info', '每张卡片最多选择 ' + MAX_CARD_TAGS + ' 个 TAG');
      ws.modal.tags = res.tags;
      renderModal();
      const nextInp = rootEl && rootEl.querySelector('#ws-pub-custom-tag');
      if (nextInp) nextInp.focus();
    }
    return;
  }

  if (e.key === 'Backspace' && !t.value) {
    if (isEdit && Array.isArray(ws.modal.draft.tags) && ws.modal.draft.tags.length) {
      e.preventDefault();
      ws.modal.draft.tags = ws.modal.draft.tags.slice(0, -1);
      renderModal();
      const nextInp = rootEl && rootEl.querySelector('#ws-edit-tag-input');
      if (nextInp) nextInp.focus();
    } else if (!isEdit && Array.isArray(ws.modal.tags) && ws.modal.tags.length) {
      e.preventDefault();
      const idInput = rootEl.querySelector('#ws-pub-id-input');
      if (idInput) ws.modal.draftId = idInput.value;
      ws.modal.tags = ws.modal.tags.slice(0, -1);
      renderModal();
      const nextInp = rootEl && rootEl.querySelector('#ws-pub-custom-tag');
      if (nextInp) nextInp.focus();
    }
  }
}

function onRootFocusOut(e) {
  const t = e.target;
  if (!t || (t.id !== 'ws-edit-tag-input' && t.id !== 'ws-pub-custom-tag')) return;
  const raw = (t.value || '').trim();
  if (!raw) return;
  // 失焦时自动把未按回车的文字转成 TAG；若点击的是弹窗内按钮（如保存/预设快选/取消），交给对应点击逻辑处理，避免重绘吞掉 click
  const rel = e.relatedTarget;
  if (rel && rel.closest && rel.closest('button')) return;
  if (t.id === 'ws-edit-tag-input' && ws.modal && ws.modal.type === 'edit') {
    const res = addTagTokens(ws.modal.draft.tags, raw);
    if (res.added > 0) {
      ws.modal.draft.tags = res.tags;
      renderModal();
    }
  } else if (t.id === 'ws-pub-custom-tag' && ws.modal && ws.modal.type === 'publish') {
    const res = addTagTokens(ws.modal.tags, raw);
    if (res.added > 0) {
      ws.modal.tags = res.tags;
      renderModal();
    }
  }
}

/* ==================== 挂载与开关生命周期（对齐 device-hub.js） ==================== */

export function mountWorkshop() {
  if (rootEl) return rootEl;
  const main = document.getElementById('main');
  if (!main) return null;
  rootEl = document.createElement('section');
  rootEl.id = 'workshop-view';
  rootEl.className = 'workshop-view';
  rootEl.hidden = true;
  main.appendChild(rootEl);

  rootEl.addEventListener('pointerdown', (ev) => {
    backdropDownTarget = ev.target;
    const media = ev.target && ev.target.closest ? ev.target.closest('#ws-live-preview .ws-media.is-cover-editable') : null;
    if (!media || ev.button !== 0 || !ws.modal || ws.modal.type !== 'edit') return;
    ev.preventDefault();
    const d = ws.modal.draft;
    const rect = media.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const startX = ev.clientX;
    const startY = ev.clientY;
    const init = coverFrameOf(d.cardStyle);
    media.classList.add('is-dragging');
    const onMove = (me) => {
      const dxPct = ((me.clientX - startX) / rect.width) * 100;
      const dyPct = ((me.clientY - startY) / rect.height) * 100;
      d.cardStyle.coverX = Math.max(-100, Math.min(100, Math.round((init.x + dxPct) * 10) / 10));
      d.cardStyle.coverY = Math.max(-100, Math.min(100, Math.round((init.y + dyPct) * 10) / 10));
      syncLiveCoverDom(coverFrameOf(d.cardStyle));
    };
    const onUp = () => {
      media.classList.remove('is-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  rootEl.addEventListener('wheel', (ev) => {
    const media = ev.target && ev.target.closest ? ev.target.closest('#ws-live-preview .ws-media.is-cover-editable') : null;
    if (!media || !ws.modal || ws.modal.type !== 'edit') return;
    ev.preventDefault();
    const d = ws.modal.draft;
    const cur = coverFrameOf(d.cardStyle);
    const delta = ev.deltaY < 0 ? 0.08 : -0.08;
    d.cardStyle.coverScale = Math.max(0.5, Math.min(3, Math.round((cur.scale + delta) * 100) / 100));
    syncLiveCoverDom(coverFrameOf(d.cardStyle));
  }, { passive: false });
  rootEl.addEventListener('click', onRootClick);
  rootEl.addEventListener('contextmenu', onRootContextMenu);
  rootEl.addEventListener('keydown', onRootKeyDown);
  rootEl.addEventListener('focusout', onRootFocusOut);
  rootEl.addEventListener('input', onRootInput);
  rootEl.addEventListener('change', onRootChange);
  window.addEventListener('paste', onWindowPaste);
  window.addEventListener('keydown', onWindowKeyDown);
  window.addEventListener('beforeunload', () => {
    if (pendingDeleteFlushTimer) { clearTimeout(pendingDeleteFlushTimer); pendingDeleteFlushTimer = null; }
    for (const [id] of pendingLocalDeletes.entries()) {
      api.workshopRemove(id).catch(() => {});
    }
    pendingLocalDeletes.clear();
  });

  dragCtrl = attachWorkshopCardDrag(rootEl, {
    canDrag: () => !ws.modal && !ws.picker && !ws.busy && ws.selectedIds.size === 0 && (ws.tab === 'local' || ws.tab === 'mine'),
    getCardById: (id) => {
      const pool = ws.tab === 'mine' ? ws.mineItems : ws.items;
      return pool.find((c) => String(c.id) === String(id)) || null;
    },
    getDropConfig: () => {
      if (ws.tab === 'local') {
        return {
          sourceTab: 'local',
          allowUpload: true,
          allowDelete: true,
          deleteLabel: '删除预设',
        };
      }
      if (ws.tab === 'mine') {
        return {
          sourceTab: 'mine',
          allowUpload: false,
          allowDelete: true,
          deleteLabel: '删除预设',
        };
      }
      return { sourceTab: ws.tab, allowUpload: false, allowDelete: false };
    },
    onUploadDrop: (card) => {
      handleCardAction('publish', card.id).catch(() => {});
    },
    onDeleteDrop: (card, cfg) => {
      const tab = (cfg && cfg.sourceTab) || ws.tab;
      if (tab === 'local') {
        scheduleLocalDeleteWithUndo(card);
      } else if (tab === 'mine') {
        deleteOwnCloudCard(card, { skipConfirm: true }).catch(() => {});
      }
    },
    onDragEnd: () => {
      if (pendingReloadAfterDrag) {
        pendingReloadAfterDrag = false;
        if (isWorkshopOpen() && ws.tab === 'local' && !ws.modal) loadLocal();
      }
    },
  });

  unsubEvents.push(on('workshop:changed', () => {
    if (!isWorkshopOpen() || ws.tab !== 'local' || ws.modal) return;
    if (dragCtrl && dragCtrl.isDragging()) {
      pendingReloadAfterDrag = true;
      return;
    }
    loadLocal();
  }));
  window.addEventListener('workshop:deeplink', (ev) => {
    handleWorkshopDeepLink(ev && ev.detail ? ev.detail : {}).catch(() => {});
  });
  return rootEl;
}

/** 响应官网 printshelf://workshop/... 深度链接唤起 */
export async function handleWorkshopDeepLink(payload = {}) {
  window.dispatchEvent(new CustomEvent('shelf:leave-overlays'));
  openWorkshop({ skipReload: true, skipTutorial: true });
  await loadLocal();
  const action = String(payload.action || '').trim();
  const cardId = String(payload.id || '').trim();
  if (action === 'upload') {
    ws.tab = 'local';
    renderShellControls();
    renderBody();
    emitToast('info', '已为你打开「我的工坊」：悬停卡片点上传图标，或点右上角「创建卡片」即可发布！', { duration: 6000 });
    return;
  }
  if (action === 'import' && cardId) {
    const doImport = async () => {
      await runLocked(async () => {
        const saved = await api.workshopCloudImportById(cardId);
        if (saved) {
          ws.tab = 'local';
          await loadLocal();
          emitToast('success', saved.alreadyDownloaded
            ? ('卡片「' + saved.name + '」已在我的工坊中')
            : ('已从打印工坊官网下载「' + saved.name + '」到我的工坊！'), { duration: 6000 });
        }
      });
    };
    if (!hasPlayerId()) {
      ws.modal = {
        type: 'identity',
        reason: '来自官网的卡片下载请求：请先填写你的工匠ID（中文/英文/数字，2~20 位），保存后将自动为你下载该卡片！',
        afterSave: doImport,
      };
      renderModal();
      return;
    }
    await doImport();
  }
}

function hasSeenWorkshopTutorial() {
  if (state.settings && state.settings.ui && state.settings.ui.workshopTutorialDone === true) return true;
  try { return localStorage.getItem(TUTORIAL_DONE_KEY) === '1'; } catch (_) { return false; }
}

function markWorkshopTutorialSeen() {
  try { localStorage.setItem(TUTORIAL_DONE_KEY, '1'); } catch (_) {}
  if (state.settings) {
    const nextUi = Object.assign({}, state.settings.ui || {}, { workshopTutorialDone: true });
    setState({ settings: Object.assign({}, state.settings, { ui: nextUi }) }, 'settings');
  }
  api.settingsUpdate({ ui: { workshopTutorialDone: true } }).catch(() => {});
}

function launchWorkshopTutorial({ manual = false } = {}) {
  openWorkshopTutorial({
    onFinish: (reason) => {
      if (!manual || reason === 'done' || reason === 'skip') {
        markWorkshopTutorialSeen();
      }
    },
  });
}

export function openWorkshop({ skipReload = false, skipTutorial = false } = {}) {
  const el = mountWorkshop();
  if (!el) return;
  const main = document.getElementById('main');
  if (main && main.classList.contains('device-mode')) {
    window.dispatchEvent(new CustomEvent('shelf:leave-device-hub'));
  }
  if (!langUnsub) {
    langUnsub = onLangChange(() => {
      if (rootEl && !rootEl.hidden) {
        renderShellControls();
        renderBody();
        renderModal();
      }
    });
  }
  ensureShell();
  el.hidden = false;
  main?.classList.add('workshop-mode');
  setState({ workshopOpen: true }, 'nav');
  document.querySelectorAll('#nav-library .nav-item.active').forEach((n) => n.classList.remove('active'));
  document.querySelector('[data-act="open-workshop"]')?.classList.add('active');

  const title = document.getElementById('view-title');
  const sub = document.getElementById('view-subtitle');
  prevTitle = title ? title.textContent : '';
  prevSub = sub ? sub.textContent : '';
  if (title) title.textContent = tr('打印工坊');
  if (sub) sub.textContent = tr('耗材卡 · 参数卡 · 标准测试件');

  if (!skipReload) reloadActiveTab();
  if (!skipTutorial && !hasSeenWorkshopTutorial()) {
    launchWorkshopTutorial({ manual: false });
  }
}

export function closeWorkshop() {
  clearTimeout(searchTimer);
  clearTimeout(pickerSearchTimer);
  pendingReloadAfterDrag = false;
  closeMenu();
  clearSelection();
  if (dragCtrl) dragCtrl.cancel();
  cancelActiveCardDissolve();
  closeWorkshopTutorial();
  if (rootEl) rootEl.hidden = true;
  ws.picker = null;
  renderPickerShell();
  ws.modal = null;
  renderModal();
  document.getElementById('main')?.classList.remove('workshop-mode');
  document.querySelector('[data-act="open-workshop"]')?.classList.remove('active');
  setState({ workshopOpen: false }, 'nav');
  const title = document.getElementById('view-title');
  const sub = document.getElementById('view-subtitle');
  if (title && prevTitle) title.textContent = prevTitle;
  if (sub && prevSub) sub.textContent = prevSub;
}

export function isWorkshopOpen() {
  return !!(rootEl && !rootEl.hidden);
}

export function isWorkshopModalOpen() {
  return !!(isWorkshopOpen() && (isWorkshopTutorialOpen() || ws.modal || ws.picker || ws.selectedIds.size > 0));
}

export function closeWorkshopModal() {
  if (isWorkshopTutorialOpen()) {
    closeWorkshopTutorial();
    return true;
  }
  if (ws.picker) {
    closeLibrary3mfPicker();
    return true;
  }
  if (ws.modal) {
    ws.modal = null;
    renderModal();
    return true;
  }
  if (ws.selectedIds.size > 0) {
    clearSelection();
    return true;
  }
  return false;
}
