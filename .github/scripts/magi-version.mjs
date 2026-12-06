// MAGI の画面の版（X.Y・マイナーの X.Y.Z・既存の旧表記 X.YZ。Zは1〜9）を解釈する。
// 並びと versionCode は X×100＋Y×10＋Z（5.9 → 590、5.91 → 591、7.2.6 → 726）。
// X.YZ と X.Y.Z は npm版が同じ（7.25 と 7.2.5 はどちらも 7.2.5）なので、npm版から画面の版は決まらない。正本は画面の版。
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const DISPLAY = /^(\d{1,2})\.(\d)(?:([1-9])|\.([1-9]))?$/;
export function parseMagiVersion(display) {
  const match = typeof display === 'string' && DISPLAY.exec(display);
  if (!match) throw new Error('invalid_magi_version');
  return {major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] || match[4] || 0)};
}
export function magiPackageVersion(display) {
  const {major, minor, patch} = parseMagiVersion(display);
  return major + '.' + minor + '.' + patch;
}
export function magiVersionCode(display) {
  const {major, minor, patch} = parseMagiVersion(display);
  return major * 100 + minor * 10 + patch;
}
// アプリの APP_VERSION（トップページ・Android・更新履歴と同じ表示）を読む。
export function magiAppVersion(root = '.') {
  const match = readFileSync(resolve(root, 'magi-app/www/app.js'), 'utf8').match(/var APP_VERSION = '([^']+)'/);
  if (!match) throw new Error('missing_app_version');
  parseMagiVersion(match[1]);
  return match[1];
}
