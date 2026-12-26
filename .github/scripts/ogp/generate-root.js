#!/usr/bin/env node
/* トップページの OGP カードを書き出す。カードは今のトップページそのものの画面。
 *
 *   node .github/scripts/ogp/generate-root.js
 *
 * 書き出すもの:
 *   images/ogp/root-ogp.webp  2400x1260
 *
 * リポジトリのルートを 127.0.0.1 で配り、まっさらなプロファイルの Chrome で開いて撮る。
 * このサイトの外（アクセス解析、Worker）への通信は止める。画面は英語・ライト。
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { launch, connect, newPage, evalJs, sleep, WEBP_QUALITY } = require('./cdp.js');

const ROOT = path.resolve(__dirname, '../../..');
const PORT = 9336;
const WIDTH = 1200;
const HEIGHT = 630;
const SCALE = 2;              // 1200x630 を dsf 2 で撮って 2400x1260

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const chrome = await launch(PORT);
  try {
    const cdp = await connect(PORT);
    const { s, sessionId } = await newPage(cdp);
    cdp.on((m) => {
      if (m.sessionId !== sessionId || m.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = m.params;
      const local = request.url.startsWith(origin + '/') || request.url.startsWith('data:');
      (local
        ? s('Fetch.continueRequest', { requestId })
        : s('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      ).catch(() => {});
    });
    await s('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await s('Emulation.setDeviceMetricsOverride', {
      width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false,
    });
    await s('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
    // 撮る機械の言語によらず英語の画面にする
    await s('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('tk.language', 'en')" });
    await s('Page.navigate', { url: origin + '/' });
    await sleep(6000);        // 起動の表示とスプラッシュが出そろうまで
    await evalJs(s, 'document.fonts.ready.then(() => document.activeElement.blur())');
    await sleep(500);

    const shot = await s('Page.captureScreenshot', {
      format: 'webp',
      quality: WEBP_QUALITY,
      clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT, scale: 1 },
    });
    const dest = path.join(ROOT, 'images', 'ogp', 'root-ogp.webp');
    fs.writeFileSync(dest, Buffer.from(shot.data, 'base64'));
    console.log('images/ogp/root-ogp.webp  ' +
      (fs.statSync(dest).size / 1024).toFixed(0) + ' KB, 2400x1260');

    cdp.ws.close();
  } finally {
    await chrome.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
