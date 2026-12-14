'use strict';
import { t as tr } from '../i18n.js';

/**
 * 启动动画控制器。
 *
 * 动画本体全是 index.html 里的内联 CSS（首帧即画、纯 transform/opacity），这里只负责
 * 「展示哪些阶段、什么时候结束」。三条收尾路径，互不冲突、且只生效一次：
 *   1. 首轮界面渲染完成 → finishBoot('ready')，淡出后移除节点；
 *   2. 挂载 / bootstrap 抛错 → bootFailed(...)，先给一句人话再淡出；
 *   3. 16 秒硬超时 → finishBoot('timeout')，绝不让遮罩盖住界面；
 *   4. 连脚本都没加载成功 → index.html 里还有一层纯 CSS 自动隐藏兜底。
 *
 * 分阶段：主进程在启动链上推 boot:stage（api.js 转成 window 的 shelf:bootstage），
 * 这里把阶段排队、每个至少展示 STAGE_EACH_MS，让「加载一会 → 后台加载一会 → 进软件」
 * 看得见；阶段本身不阻塞任何真实工作，纯视觉节奏。
 */
const FADE_MS = 280;
// 首屏缩略图在动画期间最多等 5 秒（app.js），启动链本身再留余量；超时才让动画自己退场。
const HARD_TIMEOUT_MS = 16000;
// 即便高配电脑 200ms 就加载完，也至少完整丝滑播完 ~750ms 的载入动画再进主界面
const MIN_ANIM_MS = 750;
// 进度满 100% 后停顿一小拍让眼睛看清「100% 完成」再淡出
const FULL_HOLD_MS = 160;

const STAGE_LABELS = {
  starting: tr('正在启动 PrintShelf'),
  dirs: tr('正在准备本地数据目录'),
  store: tr('正在读取本地模型库'),
  data: tr('正在加载耗材与记录'),
  services: tr('正在准备转换与设备服务'),
  ipc: tr('正在连接应用功能'),
  thumbs: tr('正在准备首屏缩略图'),
  backend: tr('后端就绪，正在绘制界面'),
  paint: tr('界面准备完成'),
};

const boot = {
  startedAt: Date.now(),
  endedAt: 0,
  reason: '',
  visible: true,
  removed: false,
  stage: 'starting',
  stages: [],
};
if (typeof window !== 'undefined') window.__printshelfBoot = boot;

let finished = false;
let leaving = false;
let timer = null;
let removeTimer = null;
let rafId = 0;
let lastFrameAt = 0;
let targetPct = 0;
let displayPct = 0;
let lastLabelName = '';

function root() {
  return typeof document !== 'undefined' ? document.getElementById('boot-splash') : null;
}

function renderProgress(pctVal) {
  const clamped = Math.max(0, Math.min(100, pctVal));
  const track = typeof document !== 'undefined' ? document.getElementById('boot-track') : null;
  const pct = typeof document !== 'undefined' ? document.getElementById('boot-pct') : null;
  if (track) {
    track.classList.add('is-determinate');
    track.style.setProperty('--boot-scale', (clamped / 100).toFixed(4));
  }
  if (pct) pct.textContent = Math.round(clamped) + '%';
}

function renderLabel(name) {
  if (!name || name === lastLabelName) return;
  lastLabelName = name;
  boot.stage = name;
  const text = typeof document !== 'undefined' ? document.getElementById('boot-stage-text') : null;
  const hint = typeof document !== 'undefined' ? document.getElementById('boot-hint') : null;
  if (text) {
    text.textContent = STAGE_LABELS[name] || (name === 'paint' ? tr('界面准备完成') : tr('正在加载…'));
    if (hint) {
      hint.classList.remove('is-changing');
      void hint.offsetWidth;
      hint.classList.add('is-changing');
    }
  }
}

function startFadeOut() {
  if (leaving) return;
  leaving = true;
  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  boot.endedAt = Date.now();
  boot.visible = false;
  const el = root();
  if (!el) { boot.removed = true; return; }
  el.classList.add('is-leaving');
  el.setAttribute('aria-hidden', 'true');
  let done = false;
  const remove = () => {
    if (done) return;
    done = true;
    if (el.parentNode) el.remove();
    boot.removed = true;
  };
  el.addEventListener('transitionend', remove, { once: true });
  removeTimer = setTimeout(remove, FADE_MS + 90);
}

function stepAnimation(now) {
  rafId = 0;
  if (leaving) return;
  const dt = lastFrameAt ? Math.min(0.05, Math.max(0.004, (now - lastFrameAt) / 1000)) : 0.016;
  lastFrameAt = now;

  // 计算当前帧的目标上限：未完成时不超过真实进度 targetPct；
  // 已完成时按 MIN_ANIM_MS 保证高配机也能完整丝滑走完 0%→100% 而不突兀跳变
  let effectiveTarget = targetPct;
  if (finished) {
    const elapsed = Date.now() - boot.startedAt;
    const minPaceCap = Math.min(100, (elapsed / MIN_ANIM_MS) * 100);
    effectiveTarget = Math.max(displayPct, Math.min(100, minPaceCap));
    if (elapsed >= MIN_ANIM_MS) effectiveTarget = 100;
  }

  const diff = effectiveTarget - displayPct;
  if (diff > 0.05) {
    // 丝滑指数逼近 + 速度平滑上限，杜绝进度条瞬移跳动
    const ease = 1 - Math.exp(-dt * (finished ? 10 : 7));
    const maxStep = (finished ? 160 : 95) * dt;
    displayPct = Math.min(effectiveTarget, displayPct + Math.min(maxStep, Math.max(diff * ease, dt * 18)));
  } else if (finished && effectiveTarget >= 100) {
    displayPct = 100;
  }

  renderProgress(displayPct);

  if (finished && displayPct >= 99.7) {
    displayPct = 100;
    renderProgress(100);
    renderLabel('paint');
    timer = setTimeout(startFadeOut, FULL_HOLD_MS);
    return;
  }

  if (finished || displayPct < targetPct - 0.05) {
    rafId = requestAnimationFrame(stepAnimation);
  }
}

function ensureRaf() {
  if (leaving || rafId) return;
  if (typeof requestAnimationFrame !== 'function') {
    displayPct = targetPct;
    renderProgress(displayPct);
    if (finished) startFadeOut();
    return;
  }
  lastFrameAt = 0;
  rafId = requestAnimationFrame(stepAnimation);
}

/** 供主进程 boot:stage 事件调用：更新真实目标进度，由 rAF 丝滑追赶 */
export function setStage(name, percent) {
  if (finished || !name) return;
  boot.stages.push(name);
  const nextPct = Math.max(targetPct, Math.min(98, Math.round(Number(percent) || 0)));
  targetPct = nextPct;
  renderLabel(name);
  ensureRaf();
}

function finish(reason) {
  if (finished) return;
  finished = true;                 // 先占位，保证 ready/error/timeout 只有第一次生效
  if (timer) { clearTimeout(timer); timer = null; }
  boot.reason = reason;
  targetPct = 100;

  if (reason === 'timeout' || reason === 'pagehide') {
    displayPct = 100;
    renderProgress(100);
    renderLabel('paint');
    startFadeOut();
    return;
  }

  ensureRaf();
}

export function finishBoot(reason = 'ready') {
  finish(reason);
}

export function bootFailed(reason = 'error', message = '') {
  // 已经正常收尾了（例如先 ready 后又有异步报错）：幂等退出，别再留定时器或改结束原因
  if (finished) return;
  const el = root();
  const hint = typeof document !== 'undefined' ? document.getElementById('boot-hint') : null;
  if (el) el.classList.add('is-error');
  // 后端明确失败 / 超时时给出具体中文原因；没有具体原因才用兜底文案
  boot.errorMessage = message || boot.errorMessage || '';
  if (hint) hint.textContent = message || tr('启动时遇到问题，已进入主界面；如有异常可查看界面提示');
  // 留 ~900ms 让人看清提示，但仍受硬超时约束
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => finish(reason), 900);
}

/** 供诊断使用：动画是否还在、停了多久 */
export function bootStatus() {
  return { ...boot, stages: boot.stages.slice(), finished, fadeMs: FADE_MS, hasTimer: !!removeTimer };
}

if (typeof window !== 'undefined') {
  window.__printshelfBootApi = { finishBoot, bootFailed, bootStatus, setStage, hardTimeoutMs: HARD_TIMEOUT_MS };
  // 主进程推来的阶段信号（api.js 转发成 shelf:bootstage）
  window.addEventListener('shelf:bootstage', (e) => {
    const d = (e && e.detail) || {};
    if (d.ok === false) return;
    setStage(d.name, d.percent);
  });
  timer = setTimeout(() => finish('timeout'), HARD_TIMEOUT_MS);
  // 主进程已经退出 / 页面被隐藏等极端情况下，回来时也别让动画卡住
  window.addEventListener('pagehide', () => finish('pagehide'), { once: true });
}
