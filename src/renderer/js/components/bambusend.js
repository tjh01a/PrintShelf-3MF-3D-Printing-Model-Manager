'use strict';
/**
 * 拓竹发送打印参数与预设管理（BETA）。
 * 支持选择 AMS 1~4 号口 / 外挂料、自动热床调平、动态流量校准、延时摄影，
 * 并可保存常用预设、开启「按默认预设一键直接发送」。
 */
import { customDialog } from './modal.js';
import { escapeHtml, icon } from '../utils.js';
import { emitToast } from '../api.js';
import { t as tr, localizeTree } from '../i18n.js';

const STORAGE_KEY = 'printshelf:bambu-send-presets:v1';

const DEFAULT_STORE = {
  presets: [
    {
      id: 'preset-default-a1',
      name: '默认 · 1号口 + 调平 + 流量校准',
      useAms: true,
      amsSlot: 0,
      bedLeveling: true,
      flowCalibration: true,
      timelapse: false,
    },
  ],
  defaultPresetId: 'preset-default-a1',
  quickSend: false,
};

function loadStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return JSON.parse(JSON.stringify(DEFAULT_STORE));
    const obj = JSON.parse(raw);
    const presets = Array.isArray(obj && obj.presets) && obj.presets.length
      ? obj.presets
      : DEFAULT_STORE.presets.slice();
    return {
      presets,
      defaultPresetId: obj && obj.defaultPresetId ? String(obj.defaultPresetId) : presets[0].id,
      quickSend: !!(obj && obj.quickSend),
    };
  } catch (_) {
    return JSON.parse(JSON.stringify(DEFAULT_STORE));
  }
}

function saveStore(store) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(store)); } catch (_) { /* 忽略配额错误 */ }
}

export function getBambuSendStore() {
  return loadStore();
}

export function getActiveBambuPreset() {
  const s = loadStore();
  return s.presets.find((p) => p.id === s.defaultPresetId) || s.presets[0] || DEFAULT_STORE.presets[0];
}

export function presetToSendOpts(preset) {
  const p = preset || DEFAULT_STORE.presets[0];
  const useAms = p.useAms !== false && Number(p.amsSlot) >= 0;
  const slot = Math.max(0, Math.min(3, Math.round(Number(p.amsSlot) || 0)));
  return {
    useAms,
    amsMapping: useAms ? [slot] : [-1],
    bedLeveling: p.bedLeveling !== false,
    flowCalibration: p.flowCalibration === true,
    timelapse: p.timelapse === true,
    presetName: p.name || '',
  };
}

export function formatBambuPresetSummary(preset) {
  const p = preset || DEFAULT_STORE.presets[0];
  const slotTxt = (p.useAms !== false && Number(p.amsSlot) >= 0) ? (tr('槽 ') + (Number(p.amsSlot) + 1)) : tr('外挂料');
  const flags = [];
  if (p.bedLeveling !== false) flags.push(tr('调平'));
  if (p.flowCalibration) flags.push(tr('流量校准'));
  if (p.timelapse) flags.push(tr('延时'));
  return `${slotTxt}${flags.length ? ' · ' + flags.join('+') : ''}`;
}

/**
 * 打开拓竹发送参数与预设配置弹窗（可用于发送前确认，也可用于纯管理预设）。
 * @param {{ fileName?: string, printer?: object, snapshot?: object, plateIndex?: number, warns?: string[], manageOnly?: boolean }} opts
 */
export async function openBambuSendDialog(opts = {}) {
  const {
    fileName = '',
    printer = {},
    snapshot = null,
    plateIndex = 1,
    warns = [],
    manageOnly = false,
  } = opts;

  let store = loadStore();
  let draft = { ...(store.presets.find((p) => p.id === store.defaultPresetId) || store.presets[0]) };
  let quickSend = !!store.quickSend;
  const mats = (snapshot && Array.isArray(snapshot.materials)) ? snapshot.materials : [];
  const matBySlot = new Map(mats.map((m) => [Number(m.slot) - 1, m]));

  const buildBody = () => {
    const presetOpts = store.presets.map((p) =>
      `<option value="${escapeHtml(p.id)}" ${p.id === draft.id ? 'selected' : ''}>${escapeHtml(p.name)}（${escapeHtml(formatBambuPresetSummary(p))}）</option>`
    ).join('');
    const slotBtns = [0, 1, 2, 3].map((idx) => {
      const m = matBySlot.get(idx);
      const active = draft.useAms !== false && Number(draft.amsSlot) === idx;
      const dot = m && m.color ? `<i class="bs-slot-dot" style="background:${escapeHtml(m.color)}"></i>` : '';
      const sub = m && m.type ? `<small>${escapeHtml(m.type)}</small>` : '';
      return `<button type="button" class="bs-slot-btn ${active ? 'active' : ''}" data-bs-slot="${idx}">${dot}<span>${idx + 1}号口</span>${sub}</button>`;
    }).join('') + `<button type="button" class="bs-slot-btn ${draft.useAms === false ? 'active' : ''}" data-bs-slot="-1"><span>外挂料</span></button>`;

    return `<div class="bs-dialog">
      <div class="bs-beta-banner">
        <span class="dh-beta">BETA</span>
        <span>发送打印功能仍在开发中；拓竹需在机器屏幕上开启「仅局域网模式 + 开发者模式」。</span>
      </div>
      ${!manageOnly ? `<div class="bs-meta">
        <div><span>切片文件</span><strong>${escapeHtml(fileName || '—')}</strong></div>
        <div><span>目标拓竹</span><strong>${escapeHtml(printer.name || printer.ip || '拓竹')}${plateIndex > 1 ? ` · 第 ${plateIndex} 盘` : ''}</strong></div>
      </div>` : ''}
      ${warns.length ? `<div class="qprint-confirm-warn">${warns.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>` : ''}

      <div class="bs-group">
        <div class="bs-label"><span>发送预设</span><em>可保存常用参数一键复用</em></div>
        <div class="bs-preset-bar">
          <select class="dh-input" id="bs-preset-sel">${presetOpts}</select>
          <button type="button" class="dh-btn ghost" data-bs-act="save-preset">存为预设</button>
          ${store.presets.length > 1 ? '<button type="button" class="dh-btn danger" data-bs-act="del-preset">删除</button>' : ''}
        </div>
        <div class="bs-save-row" id="bs-save-row" hidden>
          <input class="dh-input" id="bs-preset-name" placeholder="输入预设名，如：2号口 PLA 常用" maxlength="40">
          <button type="button" class="dh-btn primary" data-bs-act="confirm-save-preset">保存</button>
        </div>
      </div>

      <div class="bs-group">
        <div class="bs-label"><span>耗材槽位（AMS）</span><em>对应打印机料槽</em></div>
        <div class="bs-slots">${slotBtns}</div>
      </div>

      <div class="bs-group">
        <div class="bs-label"><span>打印前校准与功能</span><em>下发到拓竹局域网 MQTT</em></div>
        <div class="bs-toggles">
          <label class="bs-toggle"><input type="checkbox" id="bs-bed" ${draft.bedLeveling !== false ? 'checked' : ''}><span>自动热床调平</span></label>
          <label class="bs-toggle"><input type="checkbox" id="bs-flow" ${draft.flowCalibration ? 'checked' : ''}><span>动态流量校准</span></label>
          <label class="bs-toggle"><input type="checkbox" id="bs-tl" ${draft.timelapse ? 'checked' : ''}><span>延时摄影</span></label>
        </div>
      </div>

      <label class="bs-quick-check">
        <input type="checkbox" id="bs-quick" ${quickSend ? 'checked' : ''}>
        <span>开启一键预设发送（下次点击发送直接按当前默认预设发出，不再弹窗）</span>
      </label>
    </div>`;
  };

  return await customDialog({
    title: manageOnly ? tr('拓竹发送预设配置（BETA）') : tr('发送到拓竹打印机（BETA）'),
    width: 500,
    body: buildBody(),
    foot: manageOnly
      ? '<button type="button" class="btn btn-ghost" data-bs-act="cancel">' + tr('关闭') + '</button>' +
        '<button type="button" class="btn btn-primary" data-bs-act="done">' + tr('保存默认设置') + '</button>'
      : '<button type="button" class="btn btn-ghost" data-bs-act="cancel">' + tr('取消') + '</button>' +
        '<button type="button" class="btn btn-primary" data-bs-act="send">' + icon('i-printer') + '<span>' + tr('立即发送并打印') + '</span></button>',
    onMount(modal, close) {
      localizeTree(modal, '.bs-target-name');
      const bodyEl = modal.querySelector('.modal-body');
      const syncFromDom = () => {
        const bed = modal.querySelector('#bs-bed');
        const flow = modal.querySelector('#bs-flow');
        const tl = modal.querySelector('#bs-tl');
        const qk = modal.querySelector('#bs-quick');
        if (bed) draft.bedLeveling = !!bed.checked;
        if (flow) draft.flowCalibration = !!flow.checked;
        if (tl) draft.timelapse = !!tl.checked;
        if (qk) quickSend = !!qk.checked;
      };
      const rerender = () => {
        if (!bodyEl) return;
        bodyEl.innerHTML = buildBody();
        localizeTree(bodyEl, '.bs-target-name');
      };
      const persistCurrent = () => {
        syncFromDom();
        const idx = store.presets.findIndex((p) => p.id === draft.id);
        if (idx >= 0) store.presets[idx] = { ...draft };
        store.defaultPresetId = draft.id;
        store.quickSend = quickSend;
        saveStore(store);
      };

      modal.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'bs-preset-sel') {
          const picked = store.presets.find((p) => p.id === e.target.value);
          if (picked) {
            draft = { ...picked };
            store.defaultPresetId = picked.id;
            saveStore(store);
            rerender();
          }
        } else {
          syncFromDom();
        }
      });

      modal.addEventListener('click', (e) => {
        const slotBtn = e.target.closest('[data-bs-slot]');
        if (slotBtn) {
          syncFromDom();
          const s = Number(slotBtn.getAttribute('data-bs-slot'));
          if (s < 0) {
            draft.useAms = false;
            draft.amsSlot = -1;
          } else {
            draft.useAms = true;
            draft.amsSlot = s;
          }
          rerender();
          return;
        }
        const actBtn = e.target.closest('[data-bs-act]');
        if (!actBtn) return;
        const act = actBtn.getAttribute('data-bs-act');
        if (act === 'cancel') return close(null);
        if (act === 'save-preset') {
          const row = modal.querySelector('#bs-save-row');
          if (row) {
            row.hidden = !row.hidden;
            const inp = modal.querySelector('#bs-preset-name');
            if (!row.hidden && inp) {
              inp.value = formatBambuPresetSummary(draft);
              inp.focus();
              inp.select();
            }
          }
          return;
        }
        if (act === 'confirm-save-preset') {
          syncFromDom();
          const inp = modal.querySelector('#bs-preset-name');
          const name = String((inp && inp.value) || '').trim() || formatBambuPresetSummary(draft);
          const created = {
            ...draft,
            id: 'bp-' + Date.now().toString(36),
            name,
          };
          store.presets.push(created);
          store.defaultPresetId = created.id;
          draft = { ...created };
          saveStore(store);
          emitToast('success', '已保存预设：' + name);
          rerender();
          return;
        }
        if (act === 'del-preset') {
          if (store.presets.length <= 1) return;
          store.presets = store.presets.filter((p) => p.id !== draft.id);
          draft = { ...store.presets[0] };
          store.defaultPresetId = draft.id;
          saveStore(store);
          emitToast('success', '已删除预设');
          rerender();
          return;
        }
        if (act === 'done') {
          persistCurrent();
          emitToast('success', '已保存拓竹默认发送预设');
          return close(presetToSendOpts(draft));
        }
        if (act === 'send') {
          persistCurrent();
          return close(presetToSendOpts(draft));
        }
      });
    },
  });
}

/**
 * 解析本次发送到拓竹的参数：
 * - 若已开启 quickSend 且无警告（!forceDialog），直接返回默认预设参数实现一键发送；
 * - 否则弹出参数与预设选择弹窗。
 */
export async function resolveBambuSendOpts({ fileName, printer, snapshot, plateIndex = 1, warns = [], forceDialog = false } = {}) {
  const store = loadStore();
  if (!forceDialog && store.quickSend && (!warns || !warns.length)) {
    return presetToSendOpts(getActiveBambuPreset());
  }
  return await openBambuSendDialog({ fileName, printer, snapshot, plateIndex, warns, manageOnly: false });
}
