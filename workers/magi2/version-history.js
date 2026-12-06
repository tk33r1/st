// Workerと日次検査で共有する、I/Oなしの更新履歴の検査。
// 公開データ（data/magi-versions.json）の件数は制限しない（古い版をまとめたり消したりしない）。
// format=4は全履歴、format=3はX.Y.Zを除いた全履歴。旧画面・配布済みAPKへの応答だけdisplayVersionsで60件に制限する。
// max_bytes は tk.st から読む本文の上限（1版あたり約0.7KB）。
export const VERSION_HISTORY_LIMITS = Object.freeze({max_bytes: 524288, display_versions: 60, max_change_chars: 200});

// X.Y、マイナーの X.Y.Z、既存の旧表記 X.YZ（Z は1〜9）を同じ尺度で比較する。5.9=590、5.91=591、6.0=600、7.2.6=726。
// 7.25 と 7.2.5 は同じ値になる（npm版も同じ）ので、同じ履歴に並べると重複として弾く。
export function versionOrder(version) {
  const match = typeof version === 'string' && /^(\d{1,2})\.(\d)(?:([1-9])|\.([1-9]))?$/.exec(version);
  return match ? Number(match[1]) * 100 + Number(match[2]) * 10 + Number(match[3] || match[4] || 0) : null;
}
// 版の表記の種類。旧画面・配布済みAPKは、自分が検査できる表記の行だけを受け取る。
export const versionStyle = version => version === 'earlier' ? 'earlier'
  : /^\d{1,2}\.\d$/.test(version) ? 'major' : /^\d{1,2}\.\d\.\d$/.test(version) ? 'dotted' : 'legacy';

// 公開データを丸ごと検査する。一部だけを取り込んで履歴を欠落させない。
export function cleanVersionHistory(value) {
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  const date = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
    && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
  const text = v => typeof v === 'string' && !!v.trim() && Array.from(v).length <= VERSION_HISTORY_LIMITS.max_change_chars
    && !/[\u0000-\u001f\u007f-\u009f]/.test(v);
  if (!object(value) || Object.keys(value).some(k => k !== 'versions') || !Array.isArray(value.versions)
    || !value.versions.length) return null;
  let previous = Infinity, previousDate = '9999-12-31';
  for (const [i, row] of value.versions.entries()) {
    if (!object(row) || Object.keys(row).some(k => !['version', 'date', 'changes'].includes(k))) return null;
    const earlier = row.version === 'earlier';
    if (earlier ? i !== value.versions.length - 1 || row.date !== null
      : versionOrder(row.version) === null || !date(row.date)) return null;
    const order = earlier ? -1 : versionOrder(row.version);
    if (order >= previous || !earlier && row.date > previousDate) return null;
    if (!object(row.changes) || Object.keys(row.changes).length !== 2 || !['ja', 'en'].every(lang =>
      Array.isArray(row.changes[lang]) && row.changes[lang].length >= 2 && row.changes[lang].length <= 4
      && row.changes[lang].every(text))) return null;
    previous = order; if (!earlier) previousDate = row.date;
  }
  return value;
}


// 画面へ返す分だけに絞る。新しい版から display_versions 件で、末尾の earlier（それ以前）は残す。
export function displayVersions(versions) {
  const max = VERSION_HISTORY_LIMITS.display_versions;
  if (versions.length <= max) return versions;
  const last = versions[versions.length - 1];
  return last.version === 'earlier' ? versions.slice(0, max - 1).concat([last]) : versions.slice(0, max);
}
