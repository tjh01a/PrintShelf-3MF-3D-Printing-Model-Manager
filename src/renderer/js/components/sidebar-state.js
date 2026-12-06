'use strict';
import { t as tr } from '../i18n.js';

/**
 * 侧栏折叠状态的唯一入口。
 *
 * 一处改动要同步四个地方：body 的 class（CSS 全靠它）、state.sidebarCollapsed、
 * state.settings.ui.sidebarCollapsed（设置页「默认折叠」读的是这个）、
 * 以及切换按钮的 title / aria-expanded。以前 app.js、settings.js 各改各的，
 * 出现过「按钮写着收起、实际已经收起」「设置页开关和实际状态打架」。
 *
 * 窄屏（≤759px）下侧栏会变成盖在主区上的抽屉。抽屉默认展开会把主区左侧 232px
 * 和工具栏标题全遮住，所以进入窄屏时自动收起一次、离开窄屏时恢复原状。
 * 自动收起不写设置（silent），也不覆盖用户在窄屏下手动展开的意图。
 */
import { state, setState } from '../state.js';
import { api } from '../api.js';

/** 与 layout.css 里「侧栏变抽屉」的断点保持一致 */
export const NARROW_MAX = 759;

let autoCollapsed = false;     // 当前这次折叠是窄屏自动造成的
let narrowUserOverride = false; // 用户在窄屏下手动操作过，以用户意图为准

export function isNarrow() {
  return typeof window !== 'undefined' && window.innerWidth <= NARROW_MAX;
}

export function applySidebar(collapsed, { persist = false, silent = false } = {}) {
  const on = !!collapsed;
  const root = typeof document !== 'undefined' ? document : null;
  if (root && root.body) root.body.classList.toggle('sidebar-collapsed', on);

  const settings = state.settings || {};
  const next = {
    sidebarCollapsed: on,
  };
  // silent：只改界面，不动 settings（设置页的「侧栏默认折叠」不该被自动折叠带偏）
  if (!silent) {
    next.settings = { ...settings, ui: { ...(settings.ui || {}), sidebarCollapsed: on } };
  }
  setState(next, 'sidebar');

  const btn = root && root.getElementById ? root.getElementById('sidebar-toggle') : null;
  if (btn) {
    btn.setAttribute('aria-expanded', on ? 'false' : 'true');
    btn.title = on ? tr('展开侧栏') : tr('收起侧栏');
  }
  if (persist) api.settingsUpdate({ ui: { sidebarCollapsed: on } }).catch(() => {});
  return on;
}

export function toggleSidebar() {
  // 手动切换一律以用户意图为准：窄屏下手动展开后，不再被自动折叠顶回去
  if (isNarrow()) narrowUserOverride = true;
  autoCollapsed = false;
  return applySidebar(!state.sidebarCollapsed, { persist: true });
}

function syncNarrow() {
  if (typeof window === 'undefined') return;
  const narrow = isNarrow();
  if (narrow) {
    if (!state.sidebarCollapsed && !narrowUserOverride) {
      autoCollapsed = true;
      applySidebar(true, { persist: false, silent: true });
    }
    return;
  }
  // 回到宽屏：把窄屏期间的自动折叠撤掉，恢复用户原本的偏好
  narrowUserOverride = false;
  if (autoCollapsed) {
    autoCollapsed = false;
    applySidebar(false, { persist: false, silent: true });
  }
}

/** 启动时调用一次，并跟随窗口尺寸变化 */
export function initNarrowSidebar() {
  if (typeof window === 'undefined') return;
  syncNarrow();
  window.addEventListener('resize', syncNarrow);
}
