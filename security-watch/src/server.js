// 画面と API。すべてのリクエストで Access の JWT を確かめる（設計書 §2）。
// health 用の service token は GET /api/health だけに通す（§8）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSubscription } from './webpush.js';
import { publicSettings, updateSettings } from './store.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

async function readBody(req, limit = 32_000) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('本文が大きすぎる'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('JSON が不正'), { status: 400 }); }
}

export function health(state) {
  return {
    lastCollectedAt: state.lastCollectedAt ? new Date(state.lastCollectedAt).toISOString() : null,
    failedSources: Object.values(state.sources ?? {}).filter(s => s.ok === false).length,
  };
}

export function createServer({ store, config, verify, watcher, log = console }) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let who;
      try { who = await verify(req.headers['cf-access-jwt-assertion']); } catch (error) {
        return send(res, 403, { error: 'Cloudflare Access を通っていない' });
      }
      if (who.kind === 'health') {
        if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, health(store.loadState()));
        return send(res, 403, { error: 'この token は /api/health だけ' });
      }
      if (req.method === 'POST') {
        // ボタンの操作は同じ画面からだけ受ける（§2）。
        if (req.headers.origin !== config.publicOrigin || req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res, 403, { error: 'Origin が違う' });
      } else if (req.method !== 'GET') return send(res, 405, { error: 'GET か POST だけ' });

      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), type);
      }
      const route = `${req.method} ${url.pathname}`;
      if (route === 'GET /api/health') return send(res, 200, health(store.loadState()));
      if (route === 'GET /api/state') {
        const state = store.loadState();
        const sources = Object.fromEntries(Object.entries(state.sources).map(([k, s]) => [k, { ok: s.ok, at: s.at, error: s.error ?? null, failingSince: s.failingSince ?? null }]));
        return send(res, 200, { email: who.email, ...health(state), sources, items: state.items, subscriptions: store.loadSubs().length });
      }
      if (route === 'GET /api/push/key') return send(res, 200, { publicKey: store.loadVapid()?.publicKey ?? null });
      if (route === 'POST /api/push/subscribe') {
        const sub = validateSubscription(await readBody(req));
        const list = store.loadSubs().filter(s => s.endpoint !== sub.endpoint);
        if (list.length >= 10) return send(res, 400, { error: '登録は10台まで' });
        store.saveSubs([...list, { ...sub, createdAt: Date.now() }]);
        return send(res, 200, { ok: true });
      }
      if (route === 'POST /api/push/unsubscribe') {
        const { endpoint } = await readBody(req);
        store.saveSubs(store.loadSubs().filter(s => s.endpoint !== endpoint));
        return send(res, 200, { ok: true });
      }
      if (route === 'POST /api/push/test') {
        const ok = await watcher.broadcast({ title: '試しの通知', body: 'security-watch から届いた', tag: 'security-watch-test' }, store.loadVapid());
        return send(res, ok ? 200 : 502, ok ? { ok: true } : { error: 'どの端末にも届かなかった' });
      }
      if (route === 'POST /api/collect') {
        watcher.run({ force: true }).catch(e => log.warn(e.message));
        return send(res, 202, { ok: true });
      }
      if (route === 'GET /api/settings') return send(res, 200, publicSettings(store.loadSettings()));
      if (route === 'POST /api/settings') {
        let next;
        try { next = updateSettings(store.loadSettings(), await readBody(req)); } catch (error) { return send(res, error.status ?? 400, { error: error.message }); }
        store.saveSettings(next);
        return send(res, 200, publicSettings(next));
      }
      return send(res, 404, { error: '無い' });
    } catch (error) {
      log.warn(`${req.method} ${req.url}: ${error.message}`);
      return send(res, error.status ?? 400, { error: error.message });
    }
  });
}
