'use strict';
const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { classifyError, CATEGORY_KEYS } = require('../src/core/error-catalog');
const { ReceiptService, normalizeReceipt } = require('../src/core/receipts');
const { buildWeekly } = require('../src/core/report');
const { PrinterMonitor } = require('../src/core/monitor');

// 1. 类别覆盖
assert.deepStrictEqual(
  CATEGORY_KEYS,
  ['filament', 'thermal', 'motion', 'calibration', 'cancelled', 'other'],
  'CATEGORY_KEYS 应包含 6 大异常分类'
);

// 2. 关键词分类
assert.strictEqual(classifyError({ errorDetail: 'Filament runout detected on extruder 1' }).category, 'filament');
assert.strictEqual(classifyError({ errorDetail: 'Heater extruder not heating at expected rate' }).category, 'thermal');
assert.strictEqual(classifyError({ errorDetail: 'Move out of range: 270.000 100.000 5.000' }).category, 'motion');
assert.strictEqual(classifyError({ errorDetail: 'Bed mesh probe failed' }).category, 'calibration');
assert.strictEqual(classifyError({ errorDetail: 'Print cancelled by user' }).category, 'cancelled');
assert.strictEqual(classifyError({}).category, 'other');

// 3. 真实拓竹 print_error / 16位 & 32位 HMS 分类
const cCancel = classifyError({ errorCode: '0x0300400C' });
assert.strictEqual(cCancel.category, 'cancelled', '0x0300400C 应归类为 cancelled');
assert.strictEqual(cCancel.detail, '', '无原始报错文案时不应固化中文 detail');
assert.strictEqual(classifyError({ hms: [{ attr: 0x0700, code: 0x0001 }] }).category, 'filament');
assert.strictEqual(classifyError({ hms: [{ attr: 0x07000000, code: 0x00010002 }] }).category, 'filament');
assert.strictEqual(classifyError({ hms: [{ attr: 0x03000100, code: 0x00010001 }] }).category, 'thermal');
assert.strictEqual(classifyError({ hms: [{ attr: 0x03000A00, code: 0x00010001 }] }).category, 'motion');
assert.strictEqual(classifyError({ errorCode: 0x05004003 }).category, 'cancelled');

// 4. Receipt 归一化（含 durationMin null 兜底）与 summary errorByCategory
const r = normalizeReceipt({
  id: 'rcp-test',
  result: 'error',
  startedAt: 0,
  endedAt: 120000,
  durationMin: null,
  weightG: 12.5,
  weightSource: 'printer',
  errorCategory: 'filament',
  errorCode: 'HMS_0700_0001',
  errorDetail: 'runout',
});
assert.strictEqual(r.durationMin, 2, 'durationMin 为 null 时应按 endedAt - startedAt 计算');
assert.strictEqual(r.weightSource, 'printer');
assert.strictEqual(r.errorCategory, 'filament');
assert.strictEqual(r.errorCode, 'HMS_0700_0001');

const svc = new ReceiptService();
svc._data = {
  schemaVersion: 2,
  items: [
    normalizeReceipt({ id: '1', result: 'finished', weightG: 10, cost: 1 }),
    normalizeReceipt({ id: '2', result: 'error', errorCategory: 'filament' }),
    normalizeReceipt({ id: '3', result: 'error', errorCategory: 'filament' }),
    normalizeReceipt({ id: '4', result: 'error' }),
  ],
  seenJobs: [],
};
const sum = svc.summary();
assert.strictEqual(sum.prints, 1);
assert.strictEqual(sum.failures, 3);
assert.strictEqual(sum.errorByCategory.filament, 2);
assert.strictEqual(sum.errorByCategory.other, 1);

// 5. 周报统计 result === 'error'
const now = Date.now();
const wk = buildWeekly({
  now,
  models: [],
  categories: [],
  receipts: [
    { result: 'finished', endedAt: now, weightG: 10, cost: 1 },
    { result: 'error', endedAt: now },
  ],
});
assert.strictEqual(wk.totals.finished, 1);
assert.strictEqual(wk.totals.failed, 1, '周报应统计 result=error 的失败回执');
assert.strictEqual(wk.totals.successRate, 50);

// 6. PrinterMonitor 任务切换/终态必须重置 startedAt 与耗材累计，且跳过 auto_cali 校准任务
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-mon-test-'));
try {
  let fakeNow = 1000000;
  const mon = new PrinterMonitor({ dir: tmpDir, now: () => fakeNow });
  const emittedJobs = [];
  mon.on('job', (j) => emittedJobs.push(j));
  mon.onStatus({ id: 'p1', name: 'U1', online: true, state: 'printing', job: { name: 'jobA.gcode', percent: 10, weightG: 50, filamentUsedMm: 1000 } });
  fakeNow += 60000;
  mon.onStatus({ id: 'p1', name: 'U1', online: true, state: 'printing', job: { name: 'jobB.gcode', percent: 10 } });
  const rtB = mon.runtime.get('p1');
  assert.strictEqual(rtB.startedAt, fakeNow, '切换任务名时应重置 startedAt');
  assert.strictEqual(rtB.weightG, 0, '切换任务名时不应继承上一任务的 weightG');
  assert.strictEqual(rtB.filamentUsedMm, 0, '切换任务名时不应继承上一任务的 filamentUsedMm');
  mon.onStatus({ id: 'p1', name: 'U1', online: true, state: 'finished', job: { name: 'jobB.gcode', percent: 100 } });
  const rtEnd = mon.runtime.get('p1');
  assert.strictEqual(rtEnd.startedAt, 0, '终态后应清空 runtime.startedAt');
  assert.strictEqual(emittedJobs.length, 1);
  // 校准任务不应落回执
  fakeNow += 60000;
  mon.onStatus({ id: 'p1', name: 'U1', online: true, state: 'printing', job: { name: 'auto_cali_for_user_param.gcode', percent: 10 } });
  mon.onStatus({ id: 'p1', name: 'U1', online: true, state: 'finished', job: { name: 'auto_cali_for_user_param.gcode', percent: 100 } });
  assert.strictEqual(emittedJobs.length, 1, 'auto_cali 校准任务不应产生回执事件');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('error-catalog-tests: ALL PASSED');
