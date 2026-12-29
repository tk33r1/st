// I/O を持たない小さな処理。

export class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const bytes = text => new TextEncoder().encode(text);

export function base64url(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export const randomToken = (size = 32) => base64url(crypto.getRandomValues(new Uint8Array(size)));
export const sha256 = async text => base64url(await crypto.subtle.digest('SHA-256', bytes(text)));

export async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(await crypto.subtle.sign('HMAC', key, bytes(text)));
}

// GitHub の通知の署名と同じ形（16進）
export async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(text)))].map(one => one.toString(16).padStart(2, '0')).join('');
}

// 定数時間比較。Workers では Web Crypto の timingSafeEqual を使い、Node の試験では定数時間ループにフォールバックする
export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = bytes(a), y = bytes(b);
  if (x.byteLength !== y.byteLength) return false;
  if (typeof crypto.subtle?.timingSafeEqual === 'function') return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.byteLength; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Cookie。__Host- で始まる自分の名前だけを読む。同じ名前が2つ届いたら、どちらも信じない
export function readCookie(request, name) {
  const found = (request.headers.get('Cookie') || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(name + '=')).map(part => part.slice(name.length + 1));
  return found.length === 1 && /^[A-Za-z0-9_-]{20,100}$/.test(found[0]) ? found[0] : null;
}
export const cookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

// IP を回数の鍵にする。IPv6 は1回線に /64 が割り当てられるので、先頭64ビットでまとめる（workers/magi2 の quotaKey と同じ考え方）
export function ipGroup(ip) {
  if (!ip || !ip.includes(':')) return ip || 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail = null] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === null ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// 本文を、上限まで読む。Content-Length が無い・嘘の要求も、読みながら上限で止める
export async function readText(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) throw new HttpError(413, 'too_large');
  const reader = request.body?.getReader(), chunks = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new HttpError(413, 'too_large'); }
    chunks.push(value);
  }
  return new Blob(chunks).text();
}
export async function readForm(request, limit) {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'form_required');
  return new URLSearchParams(await readText(request, limit));
}
export async function readJson(request, limit) {
  if (!/^application\/json\b/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'json_required');
  const text = await readText(request, limit);
  let data;
  try { data = JSON.parse(text); } catch { throw new HttpError(400, 'invalid_json'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'invalid_json');
  return data;
}
