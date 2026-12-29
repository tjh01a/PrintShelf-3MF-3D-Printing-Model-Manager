'use strict';
/**
 * PrintShelf 创意工坊 · 宝可梦集换式卡牌背面 SVG 生成器。
 *
 * 按卡片绑定的 3MF 打印机型号（card.printerModel / card.name）自动匹配居中打印机简笔画：
 *   - 拓竹 A1 mini（单立柱悬臂）
 *   - 拓竹 A1 / A2L（双立柱龙门 + 4 管集线器）
 *   - 拓竹 P1 / P2 / X1 系列（封闭 CoreXY + 前玻璃门）
 *   - 拓竹 H2D / H2C 旗舰（双喷嘴 + 右侧 Vortek 换头坞）
 *   - 创想三维 K1 / K2 / i7（倒角封闭机箱 + Unicorn 喷头）
 *   - 快造 Snapmaker U1（封闭机箱 + 顶部四独立打印头停靠排）
 *   - 通用 3D 打印机（兜底）
 *
 * 构图还原设计草图：双层圆角集换卡外框 + 两条 45° 斜向警戒线 + 6 枚淘宝/京东热销
 * 3D 打印机品牌简笔徽标方框（拓竹 / 创想三维 / 快造 / 纵维立方 / 闪铸 / 智能派）。
 */

/** 根据卡片 printerModel / name / basePreset 识别具体打印机造型键 */
export function resolvePrinterKey(card = {}) {
  const hay = [
    card.printerModel,
    card.name,
    card.basePreset,
    ...(Array.isArray(card.tags) ? card.tags : []),
  ].filter(Boolean).join(' ');

  if (/\ba1\s*[-_ ]?mini\b|\ba1m\b|\bmini\b/i.test(hay) && /bambu|bbl|a1|拓竹/i.test(hay)) {
    return { key: 'a1mini', label: 'Bambu Lab A1 mini' };
  }
  if (/\bh2c\b/i.test(hay)) return { key: 'h_series', label: 'Bambu Lab H2C' };
  if (/\bh2d\b|\bh2s\b/i.test(hay)) return { key: 'h_series', label: 'Bambu Lab H2D' };
  if (/\ba2l\b/i.test(hay)) return { key: 'a1', label: 'Bambu Lab A2L' };
  if (/\ba1\b|拓竹\s*a1/i.test(hay)) return { key: 'a1', label: 'Bambu Lab A1' };
  if (/\bp1s\b/i.test(hay)) return { key: 'p_series', label: 'Bambu Lab P1S' };
  if (/\bp1p\b/i.test(hay)) return { key: 'p_series', label: 'Bambu Lab P1P' };
  if (/\bp2s\b|\bn2s\b/i.test(hay)) return { key: 'p_series', label: 'Bambu Lab P2S' };
  if (/\bx1c\b|\bx1e\b|\bx1\b|拓竹\s*[px]/i.test(hay)) return { key: 'p_series', label: 'Bambu Lab X1C' };
  if (/snapmaker|\bu1\b|快造/i.test(hay)) return { key: 'snapmaker_u1', label: 'Snapmaker U1' };
  if (/creality|sparkx|\bi7\b|\bk1[c]?\b|\bk2\b|ender|创想/i.test(hay)) {
    const sub = /\bi7\b/i.test(hay) ? 'Creality i7'
      : (/\bk2\b/i.test(hay) ? 'Creality K2' : (/\bk1/i.test(hay) ? 'Creality K1C' : 'Creality'));
    return { key: 'creality', label: sub };
  }
  if (/bambu|bbl|拓竹/i.test(hay)) return { key: 'a1', label: 'Bambu Lab' };
  return { key: 'a1mini', label: 'PrintShelf 3D' };
}

/** 居中打印机简笔画（坐标系 0..120 × 0..120，纯线性插画） */
const PRINTER_LINEART = {
  // 拓竹 A1 mini：标志性右侧单立柱 Z 轴 + 左侧悬臂 X 轴 + 紧凑热床
  a1mini: `
    <!-- 底部底座与微翘热床 -->
    <rect x="20" y="92" width="78" height="10" rx="3" fill="#e0f2fe" fill-opacity="0.45"/>
    <path d="M22 86 L72 82 L75 89 L25 93 Z" fill="#ffffff"/>
    <line x1="28" y1="88" x2="68" y2="85" stroke-width="1.4" opacity="0.65"/>
    <!-- 右侧单立柱 Z 轴塔 -->
    <rect x="76" y="18" width="16" height="74" rx="3" fill="#ffffff"/>
    <line x1="84" y1="24" x2="84" y2="86" stroke-width="1.4" stroke-dasharray="3 3" opacity="0.55"/>
    <!-- 顶部小电机盖 -->
    <rect x="73" y="13" width="22" height="7" rx="2.5" fill="#e0f2fe"/>
    <!-- 悬臂 X 轴横梁 -->
    <rect x="20" y="45" width="58" height="8" rx="2.5" fill="#ffffff"/>
    <!-- 工具头 + 挤出旋钮 + 喷嘴 -->
    <rect x="39" y="37" width="18" height="23" rx="3" fill="#ffffff"/>
    <circle cx="48" cy="46" r="3.4"/>
    <path d="M45 60 L51 60 L48 67 Z" fill="currentColor"/>
    <!-- 顶部进料 PTFE 弧线 -->
    <path d="M48 37 C48 24, 62 20, 73 24" stroke-dasharray="4 2.5" stroke-width="1.6"/>
    <!-- 右下迷你触控屏 -->
    <rect x="80" y="76" width="8" height="10" rx="1.5" fill="#bae6fd"/>
  `,

  // 拓竹 A1 / A2L：双立柱开放式龙门架 + 4 管多色集线弧 + 宽热床
  a1: `
    <!-- 底座与热床 -->
    <rect x="16" y="92" width="88" height="10" rx="3" fill="#e0f2fe" fill-opacity="0.45"/>
    <rect x="28" y="84" width="64" height="6" rx="2" fill="#ffffff"/>
    <!-- 左右双立柱与顶部横梁（龙门架） -->
    <rect x="20" y="20" width="9" height="72" rx="2.5" fill="#ffffff"/>
    <rect x="91" y="20" width="9" height="72" rx="2.5" fill="#ffffff"/>
    <rect x="18" y="15" width="84" height="8" rx="3" fill="#e0f2fe"/>
    <!-- X 轴横梁 -->
    <line x1="29" y1="50" x2="91" y2="50" stroke-width="3.2"/>
    <!-- 中央拓竹工具头 + 旋钮 + 喷嘴 -->
    <rect x="50" y="40" width="20" height="24" rx="3.5" fill="#ffffff"/>
    <circle cx="60" cy="49" r="3.8"/>
    <circle cx="60" cy="49" r="1" fill="currentColor"/>
    <path d="M57 64 L63 64 L60 71 Z" fill="currentColor"/>
    <!-- 标志性 AMS lite 四管汇流弧 -->
    <path d="M56 40 C54 27, 42 24, 34 30" stroke-width="1.4" opacity="0.75"/>
    <path d="M60 40 C60 25, 76 23, 86 30" stroke-width="1.4" opacity="0.75"/>
    <!-- 底部右侧旋转触控屏 -->
    <rect x="86" y="94" width="12" height="6" rx="1.5" fill="#bae6fd"/>
  `,

  // 拓竹 P1S / P1P / P2S / X1C：方正封闭 CoreXY 机箱 + 玻璃门 + 顶部屏 + 腔内吊挂头
  p_series: `
    <!-- 外机箱框架 -->
    <rect x="22" y="18" width="76" height="84" rx="5" fill="#ffffff"/>
    <!-- 顶部边框与屏 -->
    <line x1="22" y1="31" x2="98" y2="31" stroke-width="1.8"/>
    <rect x="29" y="22" width="22" height="6" rx="1.5" fill="#bae6fd"/>
    <circle cx="88" cy="25" r="2" fill="currentColor"/>
    <!-- 前置玻璃门 -->
    <rect x="28" y="36" width="64" height="58" rx="3" fill="#e0f2fe" fill-opacity="0.28"/>
    <!-- 玻璃门拉手 -->
    <line x1="33" y1="56" x2="33" y2="74" stroke-width="2.6"/>
    <!-- 内部 CoreXY 横杆与打印头 -->
    <line x1="31" y1="49" x2="89" y2="49" stroke-width="1.6" opacity="0.75"/>
    <rect x="52" y="42" width="16" height="17" rx="2.5" fill="#ffffff"/>
    <path d="M58 59 L62 59 L60 64 Z" fill="currentColor"/>
    <!-- 内部升降热床与 Z 丝杆 -->
    <line x1="60" y1="80" x2="60" y2="93" stroke-width="1.5" stroke-dasharray="2.5 2"/>
    <rect x="38" y="75" width="44" height="5" rx="1.5" fill="#ffffff"/>
    <!-- 玻璃反光斜线 -->
    <path d="M74 42 L85 53 M79 41 L86 48" stroke-width="1.2" opacity="0.45"/>
  `,

  // 拓竹 H2D / H2C 旗舰：高大重型机箱 + 双喷嘴头 + 右侧 Vortek 自动换头坞
  h_series: `
    <!-- 重型工业封闭机箱 -->
    <rect x="18" y="14" width="84" height="90" rx="5" fill="#ffffff"/>
    <!-- 顶部厚重顶盖与大屏 -->
    <line x1="18" y1="28" x2="102" y2="28" stroke-width="2"/>
    <rect x="34" y="18" width="32" height="6.5" rx="1.8" fill="#bae6fd"/>
    <circle cx="91" cy="21" r="2.2" fill="currentColor"/>
    <!-- 腔体视窗 -->
    <rect x="24" y="33" width="72" height="63" rx="3" fill="#e0f2fe" fill-opacity="0.25"/>
    <!-- 双喷嘴重型工具头 -->
    <line x1="26" y1="45" x2="77" y2="45" stroke-width="1.8"/>
    <rect x="40" y="38" width="24" height="19" rx="2.8" fill="#ffffff"/>
    <path d="M46 57 L50 57 L48 62 Z" fill="currentColor"/>
    <path d="M54 57 L58 57 L56 62 Z" fill="currentColor"/>
    <!-- 标志性右侧 Vortek 换头坞（3 组热端停靠位） -->
    <rect x="81" y="38" width="11" height="34" rx="2" fill="#e0f2fe"/>
    <line x1="83.5" y1="45" x2="89.5" y2="45" stroke-width="1.8"/>
    <line x1="83.5" y1="54" x2="89.5" y2="54" stroke-width="1.8"/>
    <line x1="83.5" y1="63" x2="89.5" y2="63" stroke-width="1.8"/>
    <!-- 大尺寸加热热床 -->
    <rect x="31" y="79" width="54" height="5.5" rx="1.5" fill="#ffffff"/>
    <line x1="42" y1="84.5" x2="42" y2="95" stroke-width="1.5" opacity="0.6"/>
    <line x1="74" y1="84.5" x2="74" y2="95" stroke-width="1.5" opacity="0.6"/>
  `,

  // 创想三维 K1C / K2 / i7：标志性倒角立柱封闭 CoreXY + 右下斜置触控屏
  creality: `
    <!-- 八角倒角封闭机箱 -->
    <path d="M27 18 H93 L98 23 V96 L93 101 H27 L22 96 V23 Z" fill="#ffffff"/>
    <!-- 左右粗壮立柱边线 -->
    <line x1="30" y1="18" x2="30" y2="101" stroke-width="1.5" opacity="0.5"/>
    <line x1="90" y1="18" x2="90" y2="101" stroke-width="1.5" opacity="0.5"/>
    <!-- 透明玻璃门 -->
    <rect x="33" y="28" width="54" height="58" rx="3" fill="#e0f2fe" fill-opacity="0.28"/>
    <!-- 内部单喷头（Unicorn）与滑轨 -->
    <line x1="35" y1="43" x2="85" y2="43" stroke-width="1.7"/>
    <rect x="52" y="36" width="16" height="17" rx="3" fill="#ffffff"/>
    <path d="M58 53 L62 53 L60 59 Z" fill="currentColor"/>
    <!-- 热床 -->
    <rect x="40" y="72" width="40" height="5" rx="1.5" fill="#ffffff"/>
    <!-- 底部前置斜角触控屏（创想 K/i7 辨识特征） -->
    <rect x="34" y="90" width="24" height="8" rx="2" fill="#bae6fd"/>
  `,

  // 快造 Snapmaker U1：封闭 CoreXY + 标志性顶部 4 独立快换打印头停靠排
  snapmaker_u1: `
    <!-- 全金属外框机箱 -->
    <rect x="20" y="16" width="80" height="86" rx="4.5" fill="#ffffff"/>
    <rect x="26" y="24" width="68" height="68" rx="2.5" fill="#e0f2fe" fill-opacity="0.22"/>
    <!-- 标志性顶部 4 个独立停靠工具头（T1-T4） -->
    <line x1="28" y1="30" x2="92" y2="30" stroke-width="1.6"/>
    <rect x="32" y="30" width="10" height="13" rx="1.8" fill="#ffffff"/>
    <rect x="47" y="30" width="10" height="13" rx="1.8" fill="#ffffff"/>
    <rect x="63" y="30" width="10" height="13" rx="1.8" fill="#ffffff"/>
    <rect x="78" y="30" width="10" height="13" rx="1.8" fill="#ffffff"/>
    <!-- 底部微喷嘴尖 -->
    <path d="M36 43 L38 43 L37 46 Z M51 43 L53 43 L52 46 Z M67 43 L69 43 L68 46 Z M82 43 L84 43 L83 46 Z" fill="currentColor"/>
    <!-- 工作中的打印头与热床 -->
    <line x1="28" y1="60" x2="92" y2="60" stroke-width="1.4" stroke-dasharray="3 2.5" opacity="0.6"/>
    <rect x="36" y="76" width="48" height="5.5" rx="1.5" fill="#ffffff"/>
    <!-- 顶部品牌灯带 -->
    <line x1="42" y1="20" x2="78" y2="20" stroke-width="2.4" opacity="0.7"/>
  `,
};

/** 6 枚中国淘宝/京东热销 3D 打印机品牌简笔徽标（坐标 0..36 × 0..36，上下错落排布零遮挡） */
const BRAND_STAMPS = [
  {
    // 上半区·左（红框）：拓竹 Bambu Lab（标志性双竖柱斜切竹节标）
    id: 'bambu',
    name: 'BAMBU',
    x: 22, y: 24, w: 54, h: 56,
    border: '#ef4444',
    tint: '#fef2f2',
    ink: '#16a34a',
    svg: `
      <path d="M10 6 H16 V16 L10 19 Z" fill="currentColor"/>
      <path d="M10 21 L16 18 V30 H10 Z" fill="currentColor"/>
      <path d="M20 6 H26 V13 L20 16 Z" fill="currentColor"/>
      <path d="M20 18 L26 15 V30 H20 Z" fill="currentColor"/>
    `,
  },
  {
    // 上半区·中（绿框）：创想三维 Creality（标志性六角立体 C 标）
    id: 'creality',
    name: 'CREALITY',
    x: 93, y: 24, w: 54, h: 56,
    border: '#22c55e',
    tint: '#f0fdf4',
    ink: '#15803d',
    svg: `
      <polygon points="18,4 30,11 30,25 18,32 6,25 6,11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>
      <path d="M23 14.5 A6.5 6.5 0 1 0 23 21.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="18" cy="18" r="1.8" fill="currentColor"/>
    `,
  },
  {
    // 上半区·右微沉（黄框）：快造 Snapmaker（模块化几何 S 折线标）
    id: 'snapmaker',
    name: 'SNAP',
    x: 164, y: 36, w: 54, h: 56,
    border: '#f59e0b',
    tint: '#fffbeb',
    ink: '#d97706',
    svg: `
      <path d="M25 9 H13 L9 14.5 L27 21.5 L23 27 H11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="25" cy="9" r="1.8" fill="currentColor"/>
      <circle cx="11" cy="27" r="1.8" fill="currentColor"/>
    `,
  },
  {
    // 下半区·左微升（青柠绿框）：纵维立方 Anycubic（标志性多面体立体方块）
    id: 'anycubic',
    name: 'ANYCUBIC',
    x: 22, y: 244, w: 54, h: 56,
    border: '#84cc16',
    tint: '#f7fee7',
    ink: '#4d7c0f',
    svg: `
      <polygon points="18,4 30,11 30,25 18,32 6,25 6,11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M6 11 L18 18 L30 11 M18 18 V32" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
      <polygon points="18,10 24,13.5 18,17 12,13.5" fill="currentColor" opacity="0.25"/>
    `,
  },
  {
    // 下半区·中（金黄框）：闪铸 Flashforge（标志性菱盾 + 闪电）
    id: 'flashforge',
    name: 'FLASH',
    x: 93, y: 258, w: 54, h: 56,
    border: '#eab308',
    tint: '#fefce8',
    ink: '#0284c7',
    svg: `
      <polygon points="18,4 31,14 26,31 10,31 5,14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M20 9 L13 19 H18.5 L16 27 L23 17 H17.5 Z" fill="currentColor"/>
    `,
  },
  {
    // 下半区·右（炭灰框）：智能派 Elegoo（标志性双 O 互联无限环）
    id: 'elegoo',
    name: 'ELEGOO',
    x: 164, y: 244, w: 54, h: 56,
    border: '#475569',
    tint: '#f8fafc',
    ink: '#2563eb',
    svg: `
      <circle cx="13" cy="18" r="6.5" fill="none" stroke="currentColor" stroke-width="2.5"/>
      <circle cx="23" cy="18" r="6.5" fill="none" stroke="currentColor" stroke-width="2.5"/>
      <circle cx="13" cy="18" r="2" fill="currentColor"/>
      <circle cx="23" cy="18" r="2" fill="currentColor"/>
    `,
  },
];

function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 渲染完整的宝可梦集换式风格卡牌背面 SVG。
 * @param {object} card 工坊卡片对象
 * @returns {string} 完整内联 <svg> 字符串
 */
export function renderWorkshopCardBackSvg(card = {}) {
  const { key, label } = resolvePrinterKey(card);
  const printerSvg = PRINTER_LINEART[key] || PRINTER_LINEART.a1mini;
  const kindAccent = card.kind === 'filament'
    ? '#e11d48'
    : (card.kind === 'benchmark' ? '#059669' : '#2563eb');
  const frameColor = card.kind === 'filament'
    ? '#f43f5e'
    : (card.kind === 'benchmark' ? '#10b981' : '#ef4444');
  const uid = 'cb_' + Math.random().toString(36).slice(2, 7);

  const stampsHtml = BRAND_STAMPS.map((st) => {
    const icoX = st.x + (st.w - 30) / 2;
    const icoY = st.y + 5;
    return `
      <g class="cb-stamp">
        <rect x="${st.x}" y="${st.y}" width="${st.w}" height="${st.h}" rx="7"
              fill="${st.tint}" stroke="${st.border}" stroke-width="2"/>
        <g transform="translate(${icoX}, ${icoY}) scale(0.83)" color="${st.ink}">
          ${st.svg}
        </g>
        <text x="${st.x + st.w / 2}" y="${st.y + st.h - 6}" text-anchor="middle"
              font-family="system-ui, -apple-system, sans-serif" font-size="6.8" font-weight="800"
              letter-spacing="0.4" fill="${st.border}">${st.name}</text>
      </g>
    `;
  }).join('');

  return `<svg class="ws-card-back-svg" viewBox="0 0 240 340" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs>
      <linearGradient id="${uid}_bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#ffffff"/>
        <stop offset="55%" stop-color="#f8faff"/>
        <stop offset="100%" stop-color="#eef4ff"/>
      </linearGradient>
      <pattern id="${uid}_dots" width="12" height="12" patternUnits="userSpaceOnUse">
        <circle cx="2" cy="2" r="0.85" fill="#94a3b8" fill-opacity="0.22"/>
      </pattern>
      <pattern id="${uid}_hazard" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="5" height="10" fill="#0ea5e9" fill-opacity="0.16"/>
        <rect x="5" width="5" height="10" fill="#0284c7" fill-opacity="0.03"/>
      </pattern>
      <clipPath id="${uid}_inner">
        <rect x="13" y="13" width="214" height="314" rx="12"/>
      </clipPath>
    </defs>

    <!-- 卡牌底纸 + 双层集换卡外框（呼应草图双红框） -->
    <rect x="2" y="2" width="236" height="336" rx="16" fill="url(#${uid}_bg)" stroke="${frameColor}" stroke-width="2.6"/>
    <rect x="10" y="10" width="220" height="320" rx="12" fill="url(#${uid}_dots)" stroke="${frameColor}" stroke-width="1.8" stroke-opacity="0.85"/>

    <!-- 内裁切区：两条 45° 斜向警戒线带（左上 → 右下，对应草图蓝色斜虚线） -->
    <g clip-path="url(#${uid}_inner)">
      <g transform="rotate(44 120 170)">
        <rect x="-40" y="142" width="320" height="22" fill="url(#${uid}_hazard)"/>
        <line x1="-40" y1="142" x2="280" y2="142" stroke="#0ea5e9" stroke-width="2.2" stroke-dasharray="10 7" stroke-linecap="round"/>
        <line x1="-40" y1="164" x2="280" y2="164" stroke="#0ea5e9" stroke-width="2.2" stroke-dasharray="10 7" stroke-linecap="round"/>
        <text x="120" y="156" text-anchor="middle" font-family="system-ui, sans-serif" font-size="7.5"
              font-weight="800" letter-spacing="2.4" fill="#0284c7" opacity="0.65">PRINTSHELF · CAUTION · 3D CARD</text>
      </g>
    </g>

    <!-- 四角微型星芒装饰 -->
    <g fill="${frameColor}" opacity="0.45">
      <circle cx="18" cy="18" r="2"/>
      <circle cx="222" cy="18" r="2"/>
      <circle cx="18" cy="322" r="2"/>
      <circle cx="222" cy="322" r="2"/>
    </g>

    <!-- 6 枚淘宝/京东热销 3D 打印机品牌简笔徽标方框 -->
    ${stampsHtml}

    <!-- 中央打印机主角徽章（按 3MF 型号动态切换简笔画，居中零遮挡） -->
    <g transform="translate(56, 102)">
      <rect x="0" y="0" width="128" height="132" rx="18" fill="#ffffff" fill-opacity="0.96"
            stroke="${kindAccent}" stroke-width="2.4"/>
      <rect x="5" y="5" width="118" height="122" rx="13" fill="none"
            stroke="${kindAccent}" stroke-width="1" stroke-dasharray="4 3" stroke-opacity="0.38"/>
      <g transform="translate(12, 4) scale(0.86)" fill="none" stroke="${kindAccent}" stroke-width="2.4"
         stroke-linecap="round" stroke-linejoin="round" color="${kindAccent}">
        ${printerSvg}
      </g>
      <rect x="12" y="106" width="104" height="18" rx="9" fill="${kindAccent}"/>
      <text x="64" y="118" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif"
            font-size="8.6" font-weight="700" letter-spacing="0.3" fill="#ffffff">${escAttr(label)}</text>
    </g>
  </svg>`;
}

export const ALL_PRINTER_KEYS = [
  { key: 'a1mini', label: 'Bambu Lab A1 mini' },
  { key: 'a1', label: 'Bambu Lab A1' },
  { key: 'p_series', label: 'Bambu Lab P1S / X1C' },
  { key: 'h_series', label: 'Bambu Lab H2C / H2D' },
  { key: 'creality', label: 'Creality i7 / K1C' },
  { key: 'snapmaker_u1', label: 'Snapmaker U1' },
];
