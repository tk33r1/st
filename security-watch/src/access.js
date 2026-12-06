// Cloudflare Access の JWT（Cf-Access-Jwt-Assertion）を検証する。
// Tunnel を通らずに家の中から Watcher のポートへ直接来た通信も、ここで止める。
import crypto from 'node:crypto';

const fromB64u = s => Buffer.from(String(s), 'base64url');

export function createAccessVerifier({ teamDomain, aud, emails, healthTokens, fetchImpl = fetch, now = () => Date.now() }) {
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain ?? '')) throw new Error('ACCESS_TEAM_DOMAIN は https://<チーム名>.cloudflareaccess.com の形で書く');
  if (!aud) throw new Error('ACCESS_AUD（Access のアプリの Application Audience タグ）が要る');
  const allowedEmails = new Set((emails ?? []).map(e => e.toLowerCase()));
  const allowedTokens = new Set(healthTokens ?? []);
  if (!allowedEmails.size) throw new Error('ACCESS_EMAILS が空');
  let keys = new Map(), fetchedAt = 0, lastAttempt = 0;

  async function refresh(force) {
    const t = now();
    if (!force && t - fetchedAt < 3600_000 && keys.size) return;
    if (force && t - lastAttempt < 60_000) return; // 知らない kid が続いても取りに行きすぎない
    lastAttempt = t;
    const res = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Access の公開鍵: HTTP ${res.status}`);
    const body = await res.json();
    const next = new Map();
    for (const jwk of body.keys ?? []) {
      if (jwk.kty === 'RSA' && jwk.kid) next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    }
    if (!next.size) throw new Error('Access の公開鍵が空');
    keys = next;
    fetchedAt = t;
  }

  // 通れば { kind: 'user', email } か { kind: 'health', token }。通らなければ例外。
  return async function verify(token) {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3) throw new Error('JWT が無い');
    const header = JSON.parse(fromB64u(parts[0]));
    const claims = JSON.parse(fromB64u(parts[1]));
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('JWT の形式が違う');
    await refresh(false);
    if (!keys.has(header.kid)) await refresh(true);
    const key = keys.get(header.kid);
    if (!key) throw new Error('JWT の鍵が分からない');
    if (!crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), key, fromB64u(parts[2]))) throw new Error('JWT の署名が違う');
    const t = now() / 1000;
    if (typeof claims.exp !== 'number' || claims.exp < t - 30) throw new Error('JWT の期限切れ');
    if (typeof claims.nbf === 'number' && claims.nbf > t + 30) throw new Error('JWT がまだ有効でない');
    if (claims.iss !== teamDomain) throw new Error('JWT の発行元が違う');
    const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audList.includes(aud)) throw new Error('JWT のアプリが違う');
    if (typeof claims.email === 'string' && claims.email) {
      if (!allowedEmails.has(claims.email.toLowerCase())) throw new Error('許していないメール');
      return { kind: 'user', email: claims.email };
    }
    // service token の JWT は email を持たず、common_name に Client ID が入る。
    if (typeof claims.common_name === 'string' && allowedTokens.has(claims.common_name)) return { kind: 'health', token: claims.common_name };
    throw new Error('許していない利用者');
  };
}
