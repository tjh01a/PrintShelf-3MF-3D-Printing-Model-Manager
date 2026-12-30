'use strict';
import { t as tr } from '../i18n.js';

/** Toast：订阅 shelf:toast，支持 4 色图标、撤销动作、2.5s 自动消失、hover 暂停、最多 4 条堆叠。 */
import { escapeHtml, icon } from '../utils.js';

const ICONS = {
  success: 'i-check-circle', info: 'i-info', warn: 'i-warning', error: 'i-alert',
};
const MAX = 4;
const DEFAULT_DURATION = 2500;

let container = null;
let listening = false;

function onToastEvent(e) {
  const d = (e && e.detail) || {};
  toast({
    type: d.type || 'info',
    message: d.message || '',
    actionLabel: d.actionLabel ? tr(d.actionLabel) : d.actionLabel,
    action: d.action,
    duration: d.duration,
    replaceKey: d.replaceKey || '',
  });
}

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener('shelf:toast', onToastEvent);
}

export function mountToast() {
  container = document.getElementById('toast-container');
  listen();
}

// 顶层幂等注册，保证 mount 之前的极早期提示也不丢失
listen();

export function toast({ type = 'info', message = '', actionLabel = '', action = null, duration = DEFAULT_DURATION, replaceKey = '' } = {}) {
  const root = container || document.getElementById('toast-container');
  if (!root) return;
  const kind = ICONS[type] ? type : 'info';

  // 若指定 replaceKey 且已有同类未退场提示，直接原地更新文案、动作与倒计时，杜绝连删叠罗汉
  if (replaceKey) {
    const existing = Array.from(root.children).find(
      (n) => n && n.dataset && n.dataset.replaceKey === replaceKey && !n.classList.contains('toast-leaving')
    );
    if (existing && typeof existing._toastUpdate === 'function') {
      existing._toastUpdate({ kind, message, actionLabel, action, duration });
      return;
    }
  }

  while (root.children.length >= MAX) root.removeChild(root.firstElementChild);

  const el = document.createElement('div');
  el.className = 'toast toast-' + kind;
  if (replaceKey) el.dataset.replaceKey = replaceKey;
  el.setAttribute('role', 'status');
  el.innerHTML = icon(ICONS[kind], 'ico toast-icon') +
    '<span class="toast-message">' + escapeHtml(message) + '</span>';

  let currentAction = typeof action === 'function' ? action : null;
  let actionBtn = null;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', tr('关闭'));
  closeBtn.innerHTML = icon('i-close', 'ico');

  function ensureActionBtn(lbl, fn) {
    currentAction = typeof fn === 'function' ? fn : null;
    if (lbl && currentAction) {
      if (!actionBtn) {
        actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'toast-action';
        actionBtn.addEventListener('click', () => {
          const run = currentAction;
          if (typeof run === 'function') {
            try {
              const r = run();
              if (r && typeof r.catch === 'function') r.catch(() => {});
            } catch (_) { /* 动作异常由 api 层统一提示 */ }
          }
          dismiss();
        });
        el.insertBefore(actionBtn, closeBtn);
      }
      actionBtn.textContent = lbl;
    } else if (actionBtn) {
      actionBtn.remove();
      actionBtn = null;
    }
  }

  el.appendChild(closeBtn);
  ensureActionBtn(actionLabel, action);
  root.appendChild(el);

  const dur = Number(duration);
  let remaining = isNaN(dur) ? DEFAULT_DURATION : dur;
  let timer = null;
  let startedAt = 0;

  function dismiss() {
    if (timer) { clearTimeout(timer); timer = null; }
    el.classList.add('toast-leaving');
    setTimeout(() => { if (el.parentNode) el.remove(); }, 220);
  }
  function start() {
    if (remaining <= 0 || timer) return;
    startedAt = Date.now();
    timer = setTimeout(dismiss, remaining);
  }
  function pause() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      remaining -= (Date.now() - startedAt);
      if (remaining < 0) remaining = 0;
    }
  }
  function resume() {
    if (!timer && remaining > 0) start();
  }

  el._toastUpdate = ({ kind: nextKind, message: nextMsg, actionLabel: nextLbl, action: nextAct, duration: nextDur }) => {
    el.className = 'toast toast-' + nextKind;
    const msgEl = el.querySelector('.toast-message');
    if (msgEl) msgEl.textContent = nextMsg;
    ensureActionBtn(nextLbl, nextAct);
    if (timer) { clearTimeout(timer); timer = null; }
    const nd = Number(nextDur);
    remaining = isNaN(nd) ? DEFAULT_DURATION : nd;
    start();
  };

  el.addEventListener('mouseenter', pause);
  el.addEventListener('mouseleave', resume);
  closeBtn.addEventListener('click', dismiss);
  start();
}

export function toastSuccess(msg) { return toast({ type: 'success', message: msg }); }
export function toastError(msg) { return toast({ type: 'error', message: msg }); }
