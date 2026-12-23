/**
 * 旧 MAGI の中継 Worker  —  workers.tk.st/magi*（magi/index.html が呼ぶ）
 *
 *   POST /magi            質問を自宅サーバー（magi.tk.st）へ渡し、job_id と session_id を返す
 *   GET  /magi/{job_id}   結果を返す
 *
 * 推論は自宅サーバーの1台で動く。Origin は偽装できる前提で、回数と大きさはここで必ず絞る。
 * 自宅サーバーのエラー本文には内部の情報が入りうるので、画面へは決めた文言だけを返す。
 */
import { sameSecret } from '../../magi2/secret.js';

const ALLOWED_ORIGINS = ['https://tk.st', 'https://www.tk.st'];
const BACKEND = 'https://magi.tk.st';
const RESULT_TIMEOUT_MS = 30_000;
const ASK_TIMEOUT_MS = 90_000;   // 推論中は画像の受け取りが遅れる。早く切ると、受け付け済みの質問をもう一度送らせてしまう

const MAX_QUESTION_CHARS = 4_000;
const MAX_IMAGE_BASE64 = 14_000_000;   // 画像で約10MB
const MAX_BODY_BYTES = MAX_IMAGE_BASE64 + 64_000;
const MODES = ['magi', 'free'];
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SESSION_ID = /^[\w.:-]{1,128}$/;

const MESSAGES = {
  bad_request: '送信内容を読み取れませんでした',
  question_required: '質問を入力してください',
  question_too_long: `質問は${MAX_QUESTION_CHARS.toLocaleString('en-US')}文字以内にしてください`,
  session_invalid: '会話の番号が正しくありません',
  image_invalid: '画像を読み取れませんでした',
  too_large: '画像が大きすぎます。10MB以内にしてください',
  rate_limited: '混み合っています。1分ほど待ってから送ってください',
  backend_down: 'MAGIのサーバーが応答していません。時間を置いて試してください',
  job_not_found: '審議の記録が見つかりません。もう一度送ってください',
  job_failed: '審議の途中でエラーが起きました。もう一度送ってください',
};

class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function getCorsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
    'Vary': 'Origin',
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
}

// IPv6 は1回線に /64 が丸ごと付くので、先頭64ビットで数える
function clientKey(request) {
  const ip = (request.headers.get('CF-Connecting-IP') || 'unknown').toLowerCase();
  if (!ip.includes(':') || ip.startsWith('::ffff:')) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === undefined
    ? left
    : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

async function readJson(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) throw new ApiError(413, 'too_large');
  if (!request.body) throw new ApiError(400, 'bad_request');
  // Content-Length は付けないこともできるので、読みながらも数える
  const reader = request.body.getReader(), chunks = [];
  let size = 0, body;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      throw new ApiError(413, 'too_large');
    }
    chunks.push(value);
  }
  try { body = JSON.parse(await new Blob(chunks).text()); } catch { throw new ApiError(400, 'bad_request'); }
  if (!body || typeof body !== 'object') throw new ApiError(400, 'bad_request');
  return body;
}

function parseAsk({ question, session_id, mode, image }) {
  if (typeof question !== 'string' || !question.trim()) throw new ApiError(400, 'question_required');
  if (question.length > MAX_QUESTION_CHARS) throw new ApiError(400, 'question_too_long');
  const hasSession = session_id !== undefined && session_id !== null && session_id !== '';
  if (hasSession && !(typeof session_id === 'string' && SESSION_ID.test(session_id))) throw new ApiError(400, 'session_invalid');
  const ask = {
    question,
    // 履歴は session_id ごとに持つ。無いときに決め打ちの値へまとめると、他人の会話が混ざる
    session_id: hasSession ? session_id : crypto.randomUUID(),
    mode: MODES.includes(mode) ? mode : 'magi',
  };
  if (image) {
    if (typeof image !== 'string') throw new ApiError(400, 'image_invalid');
    const data = image.replace(/^data:image\/[\w.+-]+;base64,/, '');
    if (data.length > MAX_IMAGE_BASE64) throw new ApiError(413, 'too_large');
    ask.image = data;
  }
  return ask;
}

// 自宅サーバーを呼ぶ。つながらない・時間切れ・5xx はどれも「応答していない」として扱う
async function callBackend(env, path, timeout, init = {}) {
  let res;
  try {
    res = await fetch(BACKEND + path, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.MAGI_API_KEY },
      signal: AbortSignal.timeout(timeout),
    });
    if (res.ok) return await res.json();
  } catch (e) {
    console.error('[magi] backend', e && e.name);
    throw new ApiError(502, 'backend_down');
  }
  await res.body?.cancel().catch(() => {});
  console.error('[magi] backend HTTP', res.status);
  if (res.status === 404 && path.startsWith('/result/')) throw new ApiError(404, 'job_not_found');
  throw new ApiError(502, 'backend_down');
}

async function handleAsk(request, env) {
  const own = await env.ASK_LIMIT.limit({ key: clientKey(request) });
  if (!own.success) throw new ApiError(429, 'rate_limited');
  const ask = parseAsk(await readJson(request));
  const all = await env.ASK_LIMIT_ALL.limit({ key: 'all' });
  if (!all.success) throw new ApiError(429, 'rate_limited');
  const data = await callBackend(env, ask.image ? '/ask_with_image' : '/ask', ASK_TIMEOUT_MS, {
    method: 'POST', body: JSON.stringify(ask),
  });
  if (!JOB_ID.test(data && data.job_id)) throw new ApiError(502, 'backend_down');
  return { job_id: data.job_id, session_id: ask.session_id };
}

async function handleResult(jobId, request, env) {
  if (!JOB_ID.test(jobId)) throw new ApiError(404, 'job_not_found');
  const own = await env.RESULT_LIMIT.limit({ key: clientKey(request) });
  if (!own.success) throw new ApiError(429, 'rate_limited');
  const data = await callBackend(env, `/result/${jobId}`, RESULT_TIMEOUT_MS);
  if (data.status === 'error') {
    return { status: 'error', error: MESSAGES.job_failed, code: 'job_failed' };
  }
  if (data.status !== 'done') return { status: 'processing' };
  const { rounds, discussion, final_answer } = data.result;
  return { status: 'done', result: { rounds, discussion, final_answer } };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = getCorsHeaders(origin);

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    // 認証: tk.st のブラウザ → Origin で許可、それ以外 → APIキー必須
    if (!ALLOWED_ORIGINS.includes(origin) && !sameSecret(request.headers.get('x-api-key'), env.CLIENT_API_KEY)) {
      return json({ error: 'Unauthorized' }, 401);
    }

    const path = new URL(request.url).pathname;
    try {
      if (request.method === 'POST' && path === '/magi') return json(await handleAsk(request, env), 200, cors);
      const match = path.match(/^\/magi\/([^/]+)$/);
      if (request.method === 'GET' && match) return json(await handleResult(match[1], request, env), 200, cors);
    } catch (e) {
      if (e instanceof ApiError) return json({ error: MESSAGES[e.code], code: e.code }, e.status, cors);
      console.error('[magi] internal', e && e.name);
      return json({ error: MESSAGES.backend_down, code: 'internal' }, 500, cors);
    }
    return json({ error: 'Not Found' }, 404, cors);
  },
};
