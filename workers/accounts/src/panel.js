// 管理画面の文書だけが別オリジン。Cookie・API・認証コールバックは tk.st のまま。
export const PANEL = 'https://account.tk.st';
const HOME = 'https://tk.st';
const paths = {
  GET: ['session', 'devices', 'passkey'],
  POST: ['login', 'profile', 'devices/sign-out', 'delete', 'totp', 'totp/verify', 'totp/codes',
    'totp/remove', 'codes', 'remove', 'passkey/name', 'password', 'password/mail', 'email', 'email/verify', 'achievements'],
};
export const active = env => env.PUBLIC_ORIGIN === HOME && env.PANEL_ORIGIN === PANEL;
export const panelRequest = (request, env, method = request.method) => {
  if (!active(env) || request.headers.get('Origin') !== PANEL || request.headers.get('Sec-Fetch-Site') !== 'same-site') return false;
  const url = new URL(request.url);
  return url.origin === HOME && !url.search && Object.hasOwn(paths, method) && paths[method].some(key => url.pathname === '/user/api/' + key);
};
export function allowPanel(headers) {
  headers.set('Access-Control-Allow-Origin', PANEL);
  headers.set('Access-Control-Allow-Credentials', 'true');
  headers.append('Vary', 'Origin');
}
export function preflight(request, env) {
  const method = request.headers.get('Access-Control-Request-Method');
  if (!panelRequest(request, env, method)) return null;
  const headers = new Headers({
    'Cache-Control': 'no-store', 'Access-Control-Allow-Methods': method,
    'Access-Control-Allow-Headers': 'Content-Type, X-ST-Account, X-ST-CSRF',
    'Access-Control-Max-Age': '600',
  });
  allowPanel(headers);
  return new Response(null, { status: 204, headers });
}

// 公開済みの固定資産だけを新しいリクエストで取得。親の Cookie・検索文字列・転送先は渡さない。
const assets = new Map([
  ['/', ['/account/', 'text/html']], ['/account/theme.js', ['/account/theme.js', 'application/javascript']],
  ['/account/account.js', ['/account/account.js', 'application/javascript']],
  ['/account/account.css', ['/account/account.css', 'text/css']], ['/design/system.css', ['/design/system.css', 'text/css']],
  ['/tools/qr-palette/qr-core.js', ['/tools/qr-palette/qr-core.js', 'application/javascript']],
]);
export async function panelPage(request, url, base) {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: base });
  const headers = new Headers(base);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src https://tk.st; base-uri 'none'; form-action 'none'; frame-ancestors https://tk.st");
  if (url.pathname === '/return') {
    // 結果の短い語はこのタブの子オリジンだけに残す。親の URL には完了の合図だけを渡す。
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return new Response('<!doctype html><meta charset=utf-8><title>tk.st</title><script src="/resume.js"></script>', { headers });
  }
  if (url.pathname === '/resume.js') {
    headers.set('Content-Type', 'application/javascript; charset=utf-8');
    return new Response(`if (location.origin === '${PANEL}' && window === top) {
      try {
        const result = /^#account=([a-z-]{1,64})$/.exec(location.hash)?.[1] || 'manage';
        sessionStorage.setItem('tk.panel.result', JSON.stringify({ at: Date.now(), result }));
      } catch (_) {}
      location.replace('${HOME}/#account-panel');
    }`, { headers });
  }
  const entry = assets.get(url.pathname);
  if (!entry) return new Response(null, { status: 404, headers });
  const [path, type] = entry;
  const res = await fetch(HOME + path + (/^\?v=\d+(?:_\d+)?$/.test(url.search) ? url.search : ''), { redirect: 'manual' });
  const mime = res.headers.get('Content-Type')?.split(';')[0].trim();
  if (res.status !== 200 || !(mime === type || type === 'application/javascript' && mime === 'text/javascript')) {
    await res.body?.cancel();
    return new Response(null, { status: 502, headers });
  }
  headers.set('Content-Type', type + '; charset=utf-8');
  return new Response(res.body, { headers });
}
