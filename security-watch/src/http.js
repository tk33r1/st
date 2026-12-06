// 外部の API を読む共通の処理。外から取ってきたものはデータとしてだけ扱う（設計書 §7）。
export const USER_AGENT = 'tk.st-security-watch';

export async function fetchJSON(url, { headers = {}, timeout = 30000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return { body: await res.json(), headers: res.headers };
}

export async function fetchText(url, { headers = {}, timeout = 30000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return res.text();
}

// GitHub の一覧をページ送りで全部読む（Link: rel="next"）。上限を超えたら止める。
export async function githubAll(path, { token, fetchImpl = fetch, max = 20 } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  let url = `https://api.github.com/${path.replace(/^\//, '')}`;
  const out = [];
  for (let page = 0; url; page++) {
    if (page >= max) throw new Error(`GitHub の一覧が長すぎる: ${path}`);
    const { body, headers: h } = await fetchJSON(url, { headers, fetchImpl });
    if (!Array.isArray(body)) throw new Error(`GitHub の応答が一覧でない: ${path}`);
    out.push(...body);
    url = /<([^>]+)>;\s*rel="next"/.exec(h.get('link') ?? '')?.[1] ?? null;
    if (url && !url.startsWith('https://api.github.com/')) throw new Error('GitHub の次のページの URL が不正');
  }
  return out;
}

export async function github(path, { token, fetchImpl = fetch } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  return (await fetchJSON(`https://api.github.com/${path.replace(/^\//, '')}`, { headers, fetchImpl })).body;
}
