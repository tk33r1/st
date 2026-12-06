// 版の比較と、勧告の「影響を受ける版の範囲」の判定。
// 外部の勧告の書式は揃っていないので、読めない範囲は null（不明）を返し、呼ぶ側で「要確認」にする。

// Umbrel のアプリの版に付く包装の印（例: 1.5.0-patch.2）は上流の版ではないので外す。
export function upstreamVersion(version) {
  return String(version ?? '').trim().replace(/^v/i, '').replace(/-patch\.\d+$/i, '');
}

export function parseVersion(value) {
  const match = String(value ?? '').trim().replace(/^v/i, '').match(/^(\d+(?:\.\d+)*)(?:[-+]?([0-9A-Za-z][0-9A-Za-z.-]*))?$/);
  if (!match) return null;
  return { nums: match[1].split('.').map(Number), pre: match[2] ?? null };
}

function comparePre(a, b) {
  if (a === b) return 0;
  if (a === null) return 1; // 正式版はプレリリースより新しい
  if (b === null) return -1;
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
    if (na && nb && Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// 読めない版は例外にする（黙って「古くない」と扱わない）。
export function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (!va || !vb) throw new Error(`版を比べられません: ${a} / ${b}`);
  for (let i = 0; i < Math.max(va.nums.length, vb.nums.length); i++) {
    const x = va.nums[i] ?? 0, y = vb.nums[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return comparePre(va.pre, vb.pre);
}

// GitHub の勧告の vulnerable_version_range（例: ">= 1.0.0, < 1.4.3"、"< 2.0"、"= 1.2.3"）。
// 当たれば true、外れれば false、読めなければ null。
export function inRange(version, range) {
  const v = parseVersion(version);
  if (!v || typeof range !== 'string' || !range.trim()) return null;
  for (const part of range.split(',')) {
    const m = part.trim().match(/^(<=|>=|<|>|=)?\s*v?(\d[0-9A-Za-z.+-]*)$/);
    if (!m) return null;
    const target = parseVersion(m[2]);
    if (!target) return null;
    const c = compareVersions(v, target);
    const ok = { '<': c < 0, '<=': c <= 0, '>': c > 0, '>=': c >= 0, '=': c === 0 }[m[1] || '='];
    if (!ok) return false;
  }
  return true;
}

// 「この系列では直った」と言えるか。範囲の下限（>= / >）以上で、直った版以上なら true。
// 勧告が複数の系列を書き、別の系列の範囲（例: ">= 2.39.0"、直った版なし）にも当たるときの食い違いを見分けるのに使う。
export function fixedInLine(version, range, patched) {
  if (!parseVersion(version) || typeof range !== 'string') return false;
  const lower = /(>=|>)\s*v?(\d[0-9A-Za-z.+-]*)/.exec(range);
  if (!lower || !parseVersion(lower[2]) || compareVersions(version, lower[2]) < 0) return false;
  return String(patched ?? '').split(',').map(p => p.trim().replace(/^(>=|=)\s*/, '')).some(p => parseVersion(p) && compareVersions(version, p) >= 0);
}
