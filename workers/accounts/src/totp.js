// 認証アプリのコード（TOTP、RFC 6238）とリカバリーコード。I/O は持たない。
// コードは SHA-1・6桁・30秒。Google Authenticator は、ほかの指定を読まない（google-authenticator の Key Uri Format）
import { base64url, timingSafeEqual } from './util.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', STEP = 30_000, encoder = new TextEncoder();
const SECRET_BYTES = 20, RECOVERY_BYTES = 10; // 鍵は160ビット（RFC 4226 の勧め）、リカバリーコードは80ビット（NIST SP 800-63B-4 は64ビット以上）
// 認証アプリの予備は、スマートフォンが無いたびに使うので10個。パスキーの復旧だけに使う人は1個（NIST SP 800-63B-4 の 4.2.1.1 は、登録のときに1つ渡し、使ったら新しいものに替えるよう求める）
export const RECOVERY_CODES = 10;

const base32 = bytes => { let bits = '', out = ''; for (const byte of bytes) bits += byte.toString(2).padStart(8, '0'); for (let at = 0; at < bits.length; at += 5) out += ALPHABET[parseInt(bits.slice(at, at + 5).padEnd(5, '0'), 2)]; return out; };
const unbase32 = text => { let bits = ''; for (const letter of text) bits += ALPHABET.indexOf(letter).toString(2).padStart(5, '0'); return Uint8Array.from(bits.match(/.{8}/g), byte => parseInt(byte, 2)); };
export const newSecret = () => base32(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
// 発行元は、前置きと issuer の両方に書く（Key Uri Format の勧め）。issuer をドメインにすると、Apple のパスワードが合う登録を選べる
export const otpauth = (secret, account) => `otpauth://totp/tk.st:${encodeURIComponent(account)}?secret=${secret}&issuer=tk.st&algorithm=SHA1&digits=6&period=30`;

async function codeAt(key, step) {
  const counter = new DataView(new ArrayBuffer(8)); counter.setBigUint64(0, BigInt(step));
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, counter.buffer));
  return String((mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
// 合えば、何番目の30秒のコードかを返す（同じコードを2度受け付けないために控える）。端末の時計と通信のずれは、前後1つまで
export async function matchStep(secret, code, now = Date.now()) {
  const key = await crypto.subtle.importKey('raw', unbase32(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']), current = Math.floor(now / STEP);
  let found = null;
  for (const step of [current - 1, current, current + 1]) if (timingSafeEqual(await codeAt(key, step), code)) found = step;
  return found;
}

// 画面には4文字ずつ区切って出す。入れるときは、区切りと大文字小文字を問わない
export const newRecoveryCodes = (count = RECOVERY_CODES) => Array.from({ length: count }, () => base32(crypto.getRandomValues(new Uint8Array(RECOVERY_BYTES))).toLowerCase().match(/.{4}/g).join('-'));
export const cleanCode = text => String(text ?? '').normalize('NFKC').replace(/[\s\p{Pd}\u2212\u30fc]/gu, '').toLowerCase();
export const RECOVERY = /^[a-z2-7]{16}$/;

// 鍵は、D1 だけが漏れても使えないように、Worker の secret（TOTP_KEY）で暗号にして置く。利用者の ID も一緒に確かめ、ほかの人の行と入れ替えられないようにする
// kind は用途。違う用途の鍵では開かない（token は、パスキーを足す間だけ預かる本人のトークン）
const sealKey = async (env, kind) => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', encoder.encode(kind + ':' + env.TOTP_KEY)), 'AES-GCM', false, ['encrypt', 'decrypt']);
const unbase64url = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), letter => letter.charCodeAt(0));
export async function seal(env, userId, secret, kind = 'totp') {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `1.${base64url(iv)}.${base64url(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(userId) }, await sealKey(env, kind), encoder.encode(secret)))}`;
}
export async function unseal(env, userId, sealed, kind = 'totp') {
  const [, iv, data] = sealed.split('.').map((part, at) => at ? unbase64url(part) : part);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(userId) }, await sealKey(env, kind), data));
}
