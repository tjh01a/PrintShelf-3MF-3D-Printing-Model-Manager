'use strict';
/**
 * 仅用于 UI 走查的假 GitHub Release 服务：
 *   node tools/fake-update-server.js
 * 监听 127.0.0.1:18923；配合 PRINTSHELF_UPDATE_TEST=1 和
 * PRINTSHELF_UPDATE_API=http://127.0.0.1:18923 使用。
 */
const http = require('http');

const port = Number(process.env.PRINTSHELF_FAKE_UPDATE_PORT) || 18923;
const release = {
  tag_name: 'v1.2.4',
  name: 'PrintShelf 1.2.4',
  html_url: 'https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/tag/v1.2.4',
  published_at: '2026-11-30T10:00:00Z',
  body: '· 新增软件内检查更新、下载与覆盖安装\n· 卸载只删程序，模型库 data 和原始 3MF 保留\n· 修复若干细节',
  assets: [{
    name: '3MF-Model-Manager-1.2.4-setup.exe',
    size: 86931234,
    browser_download_url: 'https://github.com/tjh01a/PrintShelf-3MF-3D-Printing-Model-Manager/releases/download/v1.2.4/3MF-Model-Manager-1.2.4-setup.exe',
    digest: 'sha256:' + '0'.repeat(64),
  }],
};

http.createServer((req, res) => {
  if (req.url.includes('/releases/latest')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(release));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
}).listen(port, '127.0.0.1', () => {
  console.log('fake update server http://127.0.0.1:' + port);
});
