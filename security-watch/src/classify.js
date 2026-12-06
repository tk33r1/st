// 危なさの区分（設計書 §4）。コードで決め、AI には判断させない。
// 例外は umbrelOS とアプリの更新の説明文で、security・CVE・脆弱性の語があればセキュリティ更新とみなす（§3）。
import { fixedInLine, inRange, upstreamVersion } from './versions.js';

export const LEVELS = ['urgent', 'high', 'medium', 'low'];
export const LEVEL_LABEL = { urgent: '緊急', high: '高', medium: '中', low: '低' };
// 本番の依存がサイト・APK に入る場所（dependency-watch.mjs の RUNTIME_DIRS と同じ）。
const RUNTIME_DIRS = ['magi-app', 'game/reverse-recaptcha'];
const SECURITY_WORDS = /\bsecurity\b|\bCVE-\d{4}-\d+|vulnerab|脆弱性|セキュリティ/i;
const SOURCE_STALE_MS = 6 * 3600_000;
const SOURCE_LABEL = { umbrel: 'Umbrel の MCP', dependabot: 'Dependabot の警告', prs: '更新の PR', depwatch: 'dependency-watch', kev: 'CISA KEV', advisories: '上流の勧告', node: 'Node.js の公式一覧', osv: 'OSV の詳細' };

const highSeverity = s => ['critical', 'high'].includes(String(s ?? '').toLowerCase());
const cvesIn = text => [...new Set(String(text ?? '').match(/CVE-\d{4}-\d+/g) ?? [])];

function item(fields) {
  return { evidence: [], links: [], ...fields };
}

function umbrelItems(data, settings, kev) {
  const out = [];
  if (!data) return out;
  if (data.os?.available) {
    const security = SECURITY_WORDS.test(data.os.releaseNotes);
    const exploited = cvesIn(data.os.releaseNotes).filter(c => kev.has(c));
    out.push(item({
      key: `umbrel-os:${data.os.version}`, area: 'umbrel', kind: 'Umbrel の本体',
      level: security || exploited.length ? 'urgent' : 'low',
      title: data.os.name || `umbrelOS ${data.os.version}`,
      what: 'Umbrel の本体（umbrelOS）の更新。再起動を伴い、その間は Watcher も止まる。',
      evidence: [...(security ? ['更新の説明にセキュリティ更新とある'] : []), ...exploited.map(c => `${c} は悪用が確認されている（KEV）`)],
      recommendation: security ? '早めに更新する（Umbrel の設定 → 更新）。' : '都合のよいときに更新する。',
      notes: data.os.releaseNotes,
    }));
  }
  for (const app of data.apps ?? []) {
    const conf = settings.apps?.[app.id] ?? {};
    const exposed = conf.exposed === true;
    if (app.updateAvailable) {
      const store = data.store?.[app.id] ?? {};
      const security = SECURITY_WORDS.test(store.releaseNotes);
      const exploited = cvesIn(store.releaseNotes).filter(c => kev.has(c));
      const level = exploited.length || (security && exposed) ? 'urgent' : security ? 'high' : 'low';
      out.push(item({
        key: `umbrel-app:${app.id}:${store.version || 'next'}`, area: 'umbrel', kind: 'Umbrel のアプリ',
        level, title: `${app.name} ${app.version} → ${store.version || '新しい版'}`,
        what: `Umbrel のアプリ「${app.name}」の更新。${exposed ? 'このアプリは外部に開いている。' : ''}`,
        evidence: [...(security ? ['更新の説明にセキュリティの語がある'] : []), ...exploited.map(c => `${c} は悪用が確認されている（KEV）`), ...(exposed ? ['外部に開いている'] : [])],
        recommendation: level === 'low' ? '急がない。' : '早めに更新する（Umbrel のアプリストア → 更新）。',
        notes: store.releaseNotes,
      }));
    }
  }
  return out;
}

function advisoryItems(advisories, data, settings, kev) {
  const out = [];
  for (const app of data?.apps ?? []) {
    const conf = settings.apps?.[app.id] ?? {};
    const version = upstreamVersion(app.version);
    for (const adv of advisories?.[app.id] ?? []) {
      const hits = adv.ranges.map(r => inRange(version, r.range));
      if (hits.length && hits.every(h => h === false)) continue;
      // 当たる範囲があっても、別の範囲で「この系列では直った」と読めるなら、書き方の食い違いとして要確認にする。
      const unknown = !hits.includes(true) || adv.ranges.some(r => fixedInLine(version, r.range, r.patched));
      const exploited = adv.cve && kev.has(adv.cve);
      const level = exploited ? 'urgent' : unknown ? 'medium' : highSeverity(adv.severity) ? (conf.exposed ? 'urgent' : 'high') : 'medium';
      const patched = adv.ranges.map(r => r.patched).filter(Boolean).join(', ');
      out.push(item({
        key: `umbrel-adv:${app.id}:${adv.ghsa}`, area: 'umbrel', kind: 'Umbrel のアプリの勧告',
        level, title: `${app.name}: ${adv.ghsa}${adv.cve ? `（${adv.cve}）` : ''}`,
        what: unknown
          ? `上流（${conf.upstream}）の勧告。入っている版（${version}）に当たるかを、勧告の書き方からは決められなかった（範囲が読めない・系列ごとの範囲が食い違う）。`
          : `上流（${conf.upstream}）の勧告が、入っている版（${version}）に当たる。`,
        evidence: [`重さ: ${adv.severity}`, ...(exploited ? [`${adv.cve} は悪用が確認されている（KEV）`] : []), ...(conf.exposed ? ['外部に開いている'] : [])],
        recommendation: app.updateAvailable ? 'Umbrel のアプリを更新する。' : `直った版${patched ? `（${patched}）` : ''}がまだ Umbrel に来ていない。外に出しているなら止めるかを考える。`,
        summary: adv.summary,
        links: [{ label: '勧告', url: adv.url }],
      }));
    }
  }
  return out;
}

const manifestDir = manifest => String(manifest).replace(/\/?(package(-lock)?\.json|requirements[^/]*\.txt)$/, '') || '/';

function tkstItems(sources, kev) {
  const out = [];
  const alerts = sources.dependabot?.data ?? [];
  const pulls = sources.prs?.data ?? [];
  const covered = new Set();
  for (const a of alerts) {
    const dir = manifestDir(a.manifest);
    const runtime = a.scope === 'runtime' && RUNTIME_DIRS.includes(dir);
    const exploited = a.cve && kev.has(a.cve);
    covered.add(`${a.package}|${a.ghsa}`);
    if (a.cve) covered.add(`${a.package}|${a.cve}`);
    const pr = pulls.find(p => p.title.includes(a.package));
    out.push(item({
      key: `dependabot:${a.number}`, area: 'tk.st', kind: '依存の脆弱性',
      level: exploited ? 'urgent' : runtime && highSeverity(a.severity) ? 'high' : 'medium',
      title: `${a.package}（${dir}）`,
      what: runtime ? 'サイトか APK に入る依存の脆弱性。' : 'ビルドや開発の道具の中の依存の脆弱性。サイトや APK には入らない。',
      evidence: [`重さ: ${a.severity}`, ...(exploited ? [`${a.cve} は悪用が確認されている（KEV）`] : []), runtime ? '本番の依存' : '開発用の依存'],
      recommendation: pr ? `PR #${pr.number} を確かめてマージする。` : a.patched ? `${a.patched} 以上へ上げる（間接依存なら親を上げる。Claude に頼む）。` : '直った版がまだ無い。使い方で影響が出るかを確かめる。',
      summary: a.summary,
      links: [{ label: `警告 #${a.number}`, url: a.url }, ...(pr ? [{ label: `PR #${pr.number}`, url: pr.url }] : [])],
    }));
  }
  const dw = sources.depwatch?.data;
  const details = sources.osv?.data ?? {};
  for (const v of dw?.vulnerabilities ?? []) {
    const ids = v.ids.filter(id => !covered.has(`${v.name}|${id}`) && !(details[id]?.aliases ?? []).some(a => covered.has(`${v.name}|${a}`)));
    if (ids.length < v.ids.length) continue; // Dependabot が同じものを出している
    const aliases = [...new Set(v.ids.flatMap(id => [id, ...(details[id]?.aliases ?? [])]))];
    const exploited = aliases.filter(a => kev.has(a));
    const severity = v.ids.map(id => details[id]?.severity).find(s => highSeverity(s)) ?? v.ids.map(id => details[id]?.severity).find(Boolean) ?? 'unknown';
    out.push(item({
      key: `osv:${v.ecosystem}:${v.name}@${v.version}:${v.ids[0]}`, area: 'tk.st', kind: '依存の脆弱性',
      level: exploited.length ? 'urgent' : v.runtime && highSeverity(severity) ? 'high' : 'medium',
      title: `${v.name}@${v.version}`,
      what: v.runtime ? 'サイトか APK に入るライブラリの脆弱性。' : 'ビルドや開発の道具の中の脆弱性。サイトや APK には入らない。',
      evidence: [`重さ: ${String(severity).toLowerCase()}`, ...exploited.map(c => `${c} は悪用が確認されている（KEV）`), `場所: ${v.sources.join(', ')}`],
      recommendation: '直った版へ上げる（同梱ライブラリは fetch-vendor.js で取り込み直す）。',
      links: v.ids.map(id => ({ label: id, url: `https://osv.dev/vulnerability/${id}` })),
    }));
  }
  for (const text of dw?.node ?? []) {
    out.push(item({ key: `node:${text}`, area: 'tk.st', kind: 'Node.js', level: 'medium', title: 'Node.js', what: text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'), recommendation: '.github/NODE_RUNTIME.md の手順で上げる。' }));
  }
  for (const p of pulls) {
    out.push(item({ key: `pr:${p.number}`, area: 'tk.st', kind: '更新の PR', level: 'low', title: p.title, what: `Dependabot の更新の PR（検査: ${{ success: '成功', failure: '失敗', pending: '未完了' }[p.checks]}）。`, recommendation: '段階4までは手で確かめてマージする。', links: [{ label: `PR #${p.number}`, url: p.url }] }));
  }
  return out;
}

function watcherItems(sources, now) {
  const out = [];
  const nd = sources.node?.data;
  const security = (nd?.newer ?? []).filter(r => r.security);
  if (security.length) {
    out.push(item({
      key: `watcher-node:${security[0].version}`, area: 'watcher', kind: 'Watcher 自身', level: 'high',
      title: `Watcher の Node.js ${nd.current} → ${security[0].version}`,
      what: 'Watcher のイメージの Node.js にセキュリティ修正が出ている。',
      evidence: ['Node.js の公式一覧で security の印'],
      recommendation: 'Dockerfile のイメージを上げ、Portainer でスタックを作り直す。',
    }));
  }
  for (const [name, s] of Object.entries(sources)) {
    if (s.ok !== false) continue;
    const since = s.failingSince ?? s.at;
    const long = now - since > SOURCE_STALE_MS;
    out.push(item({
      key: `source:${name}:${since}`, area: 'watcher', kind: '見張りの状態', level: long ? 'high' : 'medium',
      title: `${SOURCE_LABEL[name] ?? name} が取れない`,
      what: `${new Date(since).toISOString()} から失敗している。前に取れた分で判定を続けている。`,
      evidence: [String(s.error ?? '').slice(0, 300)],
      recommendation: long ? '設定（鍵・CA）と通信を確かめる。' : 'しばらく様子を見る（6時間続いたら通知する）。',
    }));
  }
  return out;
}

export function classify(state, settings, now = Date.now()) {
  const sources = state.sources ?? {};
  const kev = new Set(sources.kev?.data?.cves ?? []);
  const items = [
    ...umbrelItems(sources.umbrel?.data, settings, kev),
    ...advisoryItems(sources.advisories?.data, sources.umbrel?.data, settings, kev),
    ...tkstItems(sources, kev),
    ...watcherItems(sources, now),
  ];
  const seen = new Set();
  return items
    .filter(i => !seen.has(i.key) && seen.add(i.key))
    .sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || a.key.localeCompare(b.key));
}

// 通知の文面には件数と区画だけを書く（版や名前は画面でだけ見せる。設計書 §2）。
export function pushSummary(items) {
  const levels = ['urgent', 'high'].map(l => [l, items.filter(i => i.level === l)]).filter(([, list]) => list.length);
  if (!levels.length) return null;
  const areas = [...new Set(items.map(i => i.kind))].slice(0, 3).join('・');
  return { title: levels.map(([l, list]) => `${LEVEL_LABEL[l]} ${list.length}件`).join('・'), body: areas, tag: 'security-watch' };
}
