// API キー（x-api-key）の照合。先頭から何文字合っているかで比べる時間を変えない（応答時間からキーを1文字ずつ探らせない）。
// 長さの違いだけはすぐ返す（長さは秘密にしていない）。Workers の crypto.subtle.timingSafeEqual は Node に無いので、自前で比べる
export function sameSecret(given, secret) {
  if (typeof given !== 'string' || typeof secret !== 'string' || !secret) return false;
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(secret);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
