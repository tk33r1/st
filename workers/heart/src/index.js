// tk.st の下の帯のハートに出す、本人の最新の心拍数（Pixel Watch → Google Health API）。
//   GET /heart/api/latest → { "bpm": 72 } ／ 取れないときは { "bpm": null }
// Google とのやりとりに失敗したときだけ、同じ中身を 503 で返す。
// 健康の情報なので、返すのは最新の数字1つだけ。測った時刻は返さず、値を DB にもログにも残さない。
// API の仕様: https://developers.google.com/health/reference/rest/v4/users.dataTypes.dataPoints/list

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DATA_URL = 'https://health.googleapis.com/v4/users/me/dataTypes/heart-rate/dataPoints';
const CACHE_KEY = 'https://tk.st/heart/api/latest';
const CACHE_SECONDS = 60; // 見る人が増えても、Google に聞くのは Cloudflare の拠点ごとに1分1回ほどにする
const FAILED_SECONDS = 15; // Google の失敗は 503 で返す。画面は20秒後に一度だけ読み直すので、それより短く控える
const TIMEOUT = 8000; // Google とのやりとり全部で。画面が待つ10秒より短くする
const CLOCK_SKEW = 5 * 60000;

let access = { token: '', until: 0, from: '' }; // アクセストークン（約1時間）。この Worker のメモリーにだけ置く

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...headers },
});

async function accessToken(env, now, signal) {
  if (access.token && access.from === env.HEALTH_REFRESH_TOKEN && now < access.until) return access.token;
  const res = await fetch(TOKEN_URL, {
    method: 'POST', signal,
    body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: env.HEALTH_REFRESH_TOKEN,
      client_id: env.HEALTH_CLIENT_ID, client_secret: env.HEALTH_CLIENT_SECRET,
    }),
  });
  const data = await res.json().catch(() => null);
  // invalid_grant は許可の取り消しか期限切れ。もう一度許可する（README.md）
  if (!res.ok || typeof data?.access_token !== 'string') throw new Error(`token ${res.status} ${String(data?.error || '').slice(0, 40)}`);
  access = { token: data.access_token, until: now + (Number(data.expires_in) || 0) * 1000 - 60000, from: env.HEALTH_REFRESH_TOKEN };
  return access.token;
}

// 返ってきた一覧から、期限内でいちばん新しい値を選ぶ
export function newest(points, now, maxAge) {
  let time = -Infinity, bpm = null;
  for (const point of Array.isArray(points) ? points : []) {
    const at = Date.parse(point?.heartRate?.sampleTime?.physicalTime), value = Number(point?.heartRate?.beatsPerMinute);
    if (!(at >= now - maxAge && at <= now + CLOCK_SKEW) || at <= time || !Number.isInteger(value) || value < 1 || value > 300) continue;
    time = at; bpm = value;
  }
  return bpm;
}

export async function latest(env, now = Date.now()) {
  const maxAge = (Number(env.HEART_MAX_AGE_MINUTES) || 60) * 60000;
  const url = DATA_URL + '?' + new URLSearchParams({
    filter: `heart_rate.sample_time.physical_time >= "${new Date(now - maxAge).toISOString()}"`,
    dataSourceFamily: 'users/me/dataSourceFamilies/google-wearables',
    pageSize: '50', // 新しい順に返る
  });
  const signal = AbortSignal.timeout(TIMEOUT);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      signal,
      headers: { Authorization: 'Bearer ' + await accessToken(env, now, signal), Accept: 'application/json' },
    });
    if (res.ok) return newest((await res.json()).dataPoints, now, maxAge);
    await res.body?.cancel();
    if (res.status !== 401 || attempt) throw new Error('health ' + res.status);
    access = { token: '', until: 0, from: '' };
  }
}

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== '/heart/api/latest') return json({ error: 'not found' }, 404);
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405, { Allow: 'GET' });
    const cache = caches.default, hit = await cache.match(CACHE_KEY);
    if (hit) return hit;
    let bpm = null, failed = false;
    if (env.HEART_ENABLED === 'true' && env.HEALTH_CLIENT_ID && env.HEALTH_CLIENT_SECRET && env.HEALTH_REFRESH_TOKEN) {
      try { bpm = await latest(env); } catch (error) { failed = true; console.error('heart:', error?.message || 'failed'); }
    }
    const res = json({ bpm }, failed ? 503 : 200, { 'Cache-Control': `public, max-age=${failed ? FAILED_SECONDS : CACHE_SECONDS}` });
    ctx.waitUntil(cache.put(CACHE_KEY, res.clone()));
    return res;
  },
};
