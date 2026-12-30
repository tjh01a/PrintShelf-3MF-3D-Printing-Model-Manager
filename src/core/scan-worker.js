'use strict';
/**
 * 扫描解析 worker：把 3MF 解包/解析与文件指纹从主进程挪走。
 * 只依赖 core 的纯 Node 模块，不 require electron；主进程只负责调度、缩略图落盘与写库。
 */
const { parentPort } = require('worker_threads');
const model3mf = require('./model3mf');
const modelstl = require('./modelstl');
const modelglb = require('./modelglb');
const modelstep = require('./modelstep');
const utils = require('./utils');

parentPort.on('message', async (msg) => {
  const id = msg && msg.id;
  const filePath = msg && msg.filePath;
  try {
    const parseOpts = {
      // 扫描需要缩略图；后台回填只要 meta，传 withThumbnail:false 可少解压一张 PNG。
      withThumbnail: msg.withThumbnail !== false,
      withMeta: msg.withMeta !== false,
    };
    const parseResult = utils.isModelStl(filePath)
      ? await modelstl.parseStl(filePath, parseOpts)
      : (utils.isModelGlb(filePath)
        ? await modelglb.parseGlb(filePath, parseOpts)
        : (utils.isModelStep(filePath)
          ? await modelstep.parseStep(filePath, parseOpts)
          : await model3mf.parse3mf(filePath, parseOpts)));
    let hash = null;
    if (msg.hashEnabled !== false) {
      try { hash = await utils.hashFile(filePath); } catch (_) { hash = null; }
    }
    parentPort.postMessage({ id, ok: true, parseResult, hash });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: (e && e.message) ? e.message : String(e) });
  }
});
