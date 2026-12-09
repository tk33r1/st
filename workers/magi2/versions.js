import bundledVersions from '../../data/magi-versions.json';
import { VERSION_HISTORY } from './personas.js';
import { keepShared, readSearchText, searchDeadline } from './site-search.js';

import { cleanVersionHistory, versionOrder, VERSION_HISTORY_LIMITS } from './version-history.js';

let versionHistoryCache = null, versionHistoryExpires = 0, versionHistoryPending = null;
export async function getVersionHistory(ctx = null) {
  if (versionHistoryCache && Date.now() < versionHistoryExpires) return versionHistoryCache;
  if (versionHistoryPending) return versionHistoryPending;
  versionHistoryPending = (async () => {
    try {
      // 時間切れ・上限超え・壊れた本文は、どれも下の同梱の版に替える
      const body = await searchDeadline(VERSION_HISTORY.fetch_timeout_ms, async signal =>
        readSearchText(await fetch(VERSION_HISTORY.url, {signal}), signal, VERSION_HISTORY_LIMITS.max_bytes));
      const data = cleanVersionHistory(JSON.parse(body));
      if (!data) throw new Error('versions_invalid');
      // Workerを画面より先に出す間も、そのWorkerに同梱した最新の版を欠かさない。
      if (data.versions[0].version === 'earlier'
        || versionOrder(data.versions[0].version) < versionOrder(bundledVersions.versions[0].version)) throw new Error('versions_older');
      versionHistoryCache = data;
      versionHistoryExpires = Date.now() + VERSION_HISTORY.cache_ms;
    } catch (_) {
      // 取り直しの一時的な失敗で、取得済みの新しい履歴（同梱の版より古くないことを確かめ済み）を同梱の版へ戻さない。
      // 失敗した後は短い間隔で取り直す
      versionHistoryCache ??= cleanVersionHistory(bundledVersions);
      if (!versionHistoryCache) throw new Error('bundled_versions_invalid');
      versionHistoryExpires = Date.now() + VERSION_HISTORY.retry_ms;
    }
    return versionHistoryCache;
  })();
  keepShared(ctx, versionHistoryPending);
  try { return await versionHistoryPending; } finally { versionHistoryPending = null; }
}
// 応答と画面のキャッシュの秒数。この isolate が次に取り直すまでの残りで、取得に失敗して同梱・前回の版で答えた後は
// VERSION_HISTORY.retry_ms になる（Worker が取り直せた後も、ブラウザと画面が古い履歴を10分出し続けないように）
export function versionHistoryMaxAge() {
  return Math.max(1, Math.ceil(Math.min(VERSION_HISTORY.cache_ms, versionHistoryExpires - Date.now()) / 1000));
}
