'use strict';
/**
 * 扫描 worker 池：单 worker 串行队列起步，够把主进程的 3MF 解析长任务清空。
 * - worker 用 unref()，不会拖住 Node/测试进程退出
 * - worker 崩溃或退出时，把在途/排队任务全部 reject，由 scanner 降级回主线程单文件重试
 */
const path = require('path');
const { Worker } = require('worker_threads');

class ScanWorkerPool {
  constructor({ size = 1, workerFile = null } = {}) {
    this._size = Math.max(1, Number(size) || 1);
    this._workerFile = workerFile || path.join(__dirname, 'scan-worker.js');
    this._worker = null;
    this._queue = [];
    this._current = null;
    this._jobs = new Map();
    this._seq = 0;
    this._broken = false;
    this._idleTimer = null;
    this._expectedExit = false;
  }

  get broken() { return this._broken; }

  _ensureWorker() {
    if (this._worker) return this._worker;
    if (this._broken) throw new Error('scan worker 已停用');
    const w = new Worker(this._workerFile, { name: 'printshelf-scan' });
    w.unref();
    w.on('message', (msg) => {
      const job = this._jobs.get(msg && msg.id);
      if (!job) return;
      this._jobs.delete(msg.id);
      if (this._current && this._current.id === msg.id) this._current = null;
      if (msg.ok) job.resolve({ parseResult: msg.parseResult, hash: msg.hash });
      else job.reject(new Error(msg.error || 'worker 解析失败'));
      this._pump();
      this._armIdleStop();
    });
    w.on('error', (e) => this._failAll(e));
    w.on('exit', (code) => {
      if (this._expectedExit) { this._expectedExit = false; return; }
      if (code !== 0) this._failAll(new Error('scan worker 退出（code=' + code + '）'));
    });
    this._worker = w;
    return w;
  }

  /** @returns {Promise<{parseResult:Object, hash:String|null}>} */
  run(filePath, opts = {}) {
    if (this._broken) return Promise.reject(new Error('scan worker 已停用'));
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    return new Promise((resolve, reject) => {
      const id = ++this._seq;
      this._queue.push({ id, filePath, opts, resolve, reject });
      this._pump();
    });
  }

  /** 空闲 1s 就回收 worker：既不拖住测试/退出，又让连续扫描不用反复冷启动 */
  _armIdleStop() {
    if (this._current || this._queue.length) return;
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._current || this._queue.length) return;
      const w = this._worker;
      this._worker = null;
      this._expectedExit = true;
      if (w) { try { w.terminate(); } catch (_) { /* 忽略 */ } }
    }, 1000);
  }

  _pump() {
    if (!this._queue.length || this._current) return;
    let w;
    try { w = this._ensureWorker(); } catch (e) { this._failAll(e); return; }
    const job = this._queue.shift();
    this._current = job;
    this._jobs.set(job.id, job);
    w.postMessage({
      id: job.id,
      filePath: job.filePath,
      withThumbnail: job.opts.withThumbnail !== false,
      withMeta: job.opts.withMeta !== false,
      hashEnabled: job.opts.hashEnabled !== false,
    });
  }

  _failAll(err) {
    this._broken = true;
    const jobs = [];
    if (this._current) jobs.push(this._current);
    for (const j of this._queue) jobs.push(j);
    this._current = null;
    this._queue = [];
    for (const j of jobs) {
      this._jobs.delete(j.id);
      try { j.reject(err); } catch (_) { /* 调用方自行处理 */ }
    }
    const w = this._worker;
    this._worker = null;
    this._expectedExit = true;
    if (w) { try { w.terminate(); } catch (_) { /* 忽略 */ } }
  }

  close() {
    this._failAll(new Error('scan worker 已关闭'));
  }
}

module.exports = ScanWorkerPool;
