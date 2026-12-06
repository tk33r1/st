// /data に置く JSON の読み書き。書くときは別名に書いてから置き換え、途中で止まっても壊さない。
import fs from 'node:fs';
import path from 'node:path';

export function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(fallback);
    throw new Error(`${path.basename(file)} を読めない: ${error.message}`);
  }
}

export function writeJSON(file, value, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
}

export const EMPTY_STATE = { version: 1, sources: {}, items: [], notified: {}, firstSeen: {}, lastCollectedAt: null };
export const EMPTY_SETTINGS = { umbrelToken: '', githubToken: '', umbrelCa: '', apps: {} };

export function createStore(dir) {
  const files = { state: path.join(dir, 'state.json'), settings: path.join(dir, 'settings.json'), vapid: path.join(dir, 'vapid.json'), subs: path.join(dir, 'subscriptions.json') };
  return {
    files,
    loadState: () => ({ ...structuredClone(EMPTY_STATE), ...readJSON(files.state, EMPTY_STATE) }),
    saveState: s => writeJSON(files.state, s),
    loadSettings: () => ({ ...structuredClone(EMPTY_SETTINGS), ...readJSON(files.settings, EMPTY_SETTINGS) }),
    saveSettings: s => writeJSON(files.settings, s),
    loadVapid: () => readJSON(files.vapid, null),
    saveVapid: v => writeJSON(files.vapid, v),
    // 通知の登録は、1周の間に画面から増減しても上書きしないよう別のファイルに持つ。
    loadSubs: () => readJSON(files.subs, []),
    saveSubs: list => writeJSON(files.subs, list),
  };
}

// 設定の画面から受け取る値の検査。鍵は書くだけで、画面へは「設定済みか」しか返さない。
const APP_ID = /^[a-zA-Z0-9-_]{1,64}$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function validateApps(apps) {
  if (!apps || typeof apps !== 'object' || Array.isArray(apps)) throw new Error('アプリの設定は { "アプリID": { ... } } の形で書く');
  const out = {};
  for (const [id, conf] of Object.entries(apps)) {
    if (!APP_ID.test(id)) throw new Error(`アプリID が不正: ${id}`);
    if (!conf || typeof conf !== 'object' || Array.isArray(conf)) throw new Error(`${id} の設定が不正`);
    const unknown = Object.keys(conf).filter(k => !['exposed', 'upstream', 'policy'].includes(k));
    if (unknown.length) throw new Error(`${id} に知らない項目: ${unknown.join(', ')}`);
    if (conf.exposed !== undefined && typeof conf.exposed !== 'boolean') throw new Error(`${id}.exposed は true / false`);
    if (conf.upstream !== undefined && !REPO.test(conf.upstream)) throw new Error(`${id}.upstream は owner/repo の形`);
    if (conf.policy !== undefined && !['auto', 'ask'].includes(conf.policy)) throw new Error(`${id}.policy は auto / ask`);
    out[id] = { ...conf };
  }
  return out;
}

export function updateSettings(current, input) {
  const next = { ...current };
  for (const key of ['umbrelToken', 'githubToken']) {
    if (input[key] === undefined || input[key] === '') continue;
    if (typeof input[key] !== 'string' || input[key].length > 500 || /\s/.test(input[key])) throw new Error(`${key} が不正`);
    next[key] = input[key];
  }
  if (input.umbrelCa !== undefined && input.umbrelCa !== '') {
    const pem = String(input.umbrelCa).trim();
    if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(pem) || pem.length > 10000) throw new Error('CA は PEM（BEGIN CERTIFICATE）で貼る');
    next.umbrelCa = pem + '\n';
  }
  if (input.apps !== undefined) next.apps = validateApps(typeof input.apps === 'string' ? JSON.parse(input.apps) : input.apps);
  return next;
}

export function publicSettings(s) {
  return { umbrelToken: Boolean(s.umbrelToken), githubToken: Boolean(s.githubToken), umbrelCa: Boolean(s.umbrelCa), apps: s.apps };
}
