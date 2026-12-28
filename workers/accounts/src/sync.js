// 端末間の同期。呼び方（PERSONAL）を除いて中身は解釈せず、通し番号（rev）と、直前に見た版（base）の照合だけを受け持つ。
// 混ぜ方・競合の残し方は画面（index.html の ACCOUNT_SYNC の区画）が決める。
import { HttpError, readJson } from './util.js';

// item は、D1 の1行の上限（2MB）に収める。pageBytes は、1回の受け取りで返す大きさの目安
export const LIMITS = { item: 1_900_000, request: 2_100_000, items: 400, bytes: 50_000_000, perRequest: 20, page: 8, pageBytes: 2_500_000, dailyWrites: 3000 };
const APP = 'magi';
const ITEM_ID = /^(?:chat:[A-Za-z0-9_-]{1,160}|set:[a-z0-9_]{1,60})$/;
const size = text => new TextEncoder().encode(text).byteLength;
// 画像か共有した記事の付いた会話。2026-12-28 より前の画面（Android 7.8.2 まで）は読めず、落とした写しを送ってくることがある
const hasMedia = body => !!body && (body.includes('"type":"image_url"') || body.includes('"shared":{'));
const shape = row => ({ id: row.id, rev: row.rev, body: row.body === null ? null : JSON.parse(row.body) });

// 前の世代の続きとして書き込ませない（送っている途中の端末・ほかの端末が、消したデータを戻さないように）
function requireEpoch(user, epoch) {
  if (Number(epoch) !== user.epoch) throw new HttpError(409, 'sync_cleared');
}

// ただ1つ中身を読む設定。MAGI の呼び方は、「アカウントの管理」で決めた名前（app = 'profile' の name）と同じものにする
export const PERSONAL = 'set:magi_personalization_v1';
const personal = body => { try { const value = JSON.parse(JSON.parse(body)); return value?.enabled === true ? value : {}; } catch { return {}; } };
export function calledName(body) {
  const name = personal(body).preferred_name;
  return typeof name === 'string' && name.length <= 200 ? name : '';
}
// 端末が呼び方を変えたら、同じトランザクションで決めた名前も変える（空にしたら消す）。カスタム指示だけの変更では触らない。
// 直前の文で書けたとき（その行が最新の番号を持つとき）だけ動く
function profileName(env, user, before, name) {
  if (name === before) return [];
  const written = `EXISTS (SELECT 1 FROM sync_items i JOIN users u ON u.id = i.user_id WHERE i.user_id = ?1 AND i.app = '${APP}' AND i.id = '${PERSONAL}' AND i.rev = u.sync_seq AND u.sync_epoch = ?2)`;
  return [name
    ? env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT ?1, 'profile', 'name', 1, ?3, ?4, ?5 WHERE ${written}
       ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`
    ).bind(user.id, user.epoch, name, size(name), Date.now())
    : env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?1 AND app = 'profile' AND id = 'name' AND ${written}`).bind(user.id, user.epoch)];
}
// 決めた名前を呼び方に写す。カスタム指示は残し、形は画面の cleanAgentPersonalization と同じにする。各端末は、ふつうの同期で受け取る。
// now は、名前と一緒に読んだ行。その後に端末が書いていたら何もしない（呼び出し側が読み直す）
export function setCalledName(env, user, name, now) {
  const body = JSON.stringify(JSON.stringify({ version: 1, enabled: true, preferred_name: name, custom_instructions: personal(now?.body).custom_instructions || '' }));
  return put(env, user, { id: PERSONAL, base: now?.rev || 0, body, bytes: size(body) });
}

// 1件を書き、新しい番号を返す（書けなければ undefined）。通し番号を進めるのと書くのを1つのトランザクションにする。別々だと、小さい番号が後から現れて取りこぼす。
// 書けなかった（照合の後に別の端末が書いた）ときも番号は進むが、欠番は害が無い
async function put(env, user, item, after = []) {
  const [, written] = await env.DB.batch([
    env.DB.prepare("UPDATE users SET sync_seq = sync_seq + 1 WHERE id = ?1 AND status = 'active' AND sync_epoch = ?2").bind(user.id, user.epoch),
    env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
       SELECT id, ?2, ?3, sync_seq, ?4, ?5, ?6 FROM users WHERE id = ?1 AND status = 'active' AND sync_epoch = ?8
       ON CONFLICT (user_id, app, id) DO UPDATE
         SET rev = excluded.rev, body = excluded.body, size = excluded.size, updated_at = excluded.updated_at
         WHERE sync_items.rev = ?7
       RETURNING rev`
    ).bind(user.id, APP, item.id, item.body, item.bytes, Date.now(), item.base, user.epoch),
    ...after,
  ]);
  return written.results[0]?.rev;
}

export async function pull(env, user, url) {
  requireEpoch(user, url.searchParams.get('epoch'));
  const since = Number(url.searchParams.get('since') || 0);
  if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, 'invalid_cursor');
  // 画像の付いた会話は大きいので、先に大きさだけを見て、返す分を決める
  const { results: next } = await env.DB.prepare(
    'SELECT rev, size FROM sync_items WHERE user_id = ?1 AND app = ?2 AND rev > ?3 ORDER BY rev LIMIT ?4'
  ).bind(user.id, APP, since, LIMITS.page + 1).all();
  let count = 0, bytes = 0;
  while (count < Math.min(next.length, LIMITS.page) && (!count || bytes + next[count].size <= LIMITS.pageBytes)) bytes += next[count++].size;
  if (!count) return { items: [], cursor: since, more: false };
  const cursor = next[count - 1].rev;
  const { results: rows } = await env.DB.prepare(
    'SELECT id, rev, body FROM sync_items WHERE user_id = ?1 AND app = ?2 AND rev > ?3 AND rev <= ?4 ORDER BY rev'
  ).bind(user.id, APP, since, cursor).all();
  return { items: rows.map(shape), cursor, more: next.length > count };
}

export async function push(env, user, request, countUp) {
  const { items, epoch, v } = await readJson(request, LIMITS.request);
  requireEpoch(user, epoch);
  if (!Array.isArray(items) || !items.length || items.length > LIMITS.perRequest) throw new HttpError(400, 'invalid_items');
  const seen = new Set();
  const clean = items.map(item => {
    if (!item || typeof item.id !== 'string' || !ITEM_ID.test(item.id) || seen.has(item.id)
      || !Number.isSafeInteger(item.base) || item.base < 0 || item.body === undefined) throw new HttpError(400, 'invalid_items');
    seen.add(item.id);
    const body = item.body === null ? null : JSON.stringify(item.body);
    const bytes = body === null ? 0 : size(body);
    if (bytes > LIMITS.item) throw new HttpError(413, 'item_too_large');
    return { id: item.id, base: item.base, body, bytes };
  });
  if (!await countUp(`sync:${user.id}`, LIMITS.dailyWrites, clean.length)) throw new HttpError(429, 'too_many_writes');

  const total = await env.DB.prepare(
    'SELECT COUNT(body) AS items, COALESCE(SUM(size), 0) AS bytes FROM sync_items WHERE user_id = ?1 AND app = ?2'
  ).bind(user.id, APP).first();
  const results = [];
  for (const item of clean) {
    const now = await env.DB.prepare('SELECT id, rev, body, size FROM sync_items WHERE user_id = ?1 AND app = ?2 AND id = ?3')
      .bind(user.id, APP, item.id).first();
    // ほかの端末が先に書いていた。今の版を返し、画面に混ぜてもらう
    // 画像や記事を読めない前の画面が、落とした写しで上書きしようとしたときも（その画面は、端末の内容を残したまま送るのをやめる）
    if (now && (now.rev !== item.base || !(v >= 2) && item.body !== null && hasMedia(now.body) && !hasMedia(item.body))) { results.push({ ...shape(now), status: 'conflict' }); continue; }
    if (item.body === null && !now) { results.push({ id: item.id, status: 'ok', rev: 0 }); continue; }
    const items = total.items + (item.body !== null && !now?.body ? 1 : 0), bytes = total.bytes + item.bytes - (now?.size || 0);
    if (item.body !== null && (items > LIMITS.items || bytes > LIMITS.bytes)) { results.push({ id: item.id, status: 'full' }); continue; }
    const rev = await put(env, user, item, item.id === PERSONAL ? profileName(env, user, calledName(now?.body), calledName(item.body)) : []);
    if (rev) {
      Object.assign(total, { items, bytes });
      results.push({ id: item.id, status: 'ok', rev });
    } else {
      const latest = await env.DB.prepare('SELECT id, rev, body FROM sync_items WHERE user_id = ?1 AND app = ?2 AND id = ?3')
        .bind(user.id, APP, item.id).first();
      results.push(latest ? { ...shape(latest), status: 'conflict' } : { id: item.id, status: 'retry' });
    }
  }
  return { results };
}
