import { CRISIS, MEMORY, MEMORIZER } from '../personas.js';
import { ATTACHMENTS, CONVERSATION_STORE, DEBATE, DEFAULTS, FACT_ANSWER, FAST_REPLY, INTENT_CLASSIFY, LINE_CONTROL_RE, MAGI_MODE, MALICE_REPLY, MUSIC_CONSULT, PERSONAS, PERSONA_CONTEXT, PERSONA_GUIDE, PERSONA_TEMPERATURE, PRIVACY, PROMPT_REACTION, PROVIDERS, RESEARCH, SEARCH_CLICK, SHARED, SITE_GUIDE, SPEECH, SITE_RANK, SITE_SEARCH, STREAM, SUGGESTER, SYNTHESIZER, SYNTH_BIAS, TEXT_CONTROL_RE, TITLER } from '../personas.js';
import { cleanMotion, parseVote, magiTally, cleanMagiHistory, magiHistoryNote } from '../magi-mode.js';
import { pickReaction, reactionSplitter, reactionText, userReaction, withReactionRule } from '../reactions.js';
import { billingFailureBody, chatPageEvent, getSitePages, getSiteSnapshot, isBillingFailure, readLimited, resolveSiteHistory, searchDeadline, searchFailure, searchSlice, selectSitePages, sha256, siteGuide, snapshotHash } from '../site-search.js';
import { rankCandidateHash, rankQuery, rankSearch, rankSiteUrl } from '../site-rank.js';
import { filterRankItems, getDailySnapshot, getRankSnapshot, isDailyScope, isSearchScope, normalizeScopeFilters, rankScopeConfig, rankScopeEnabled, scopeGeneration, searchScope } from '../search-scope.js';
import { classifyImageAssets, classifyQuery, cleanReplyLanguage, classifySlice, classifyTail, crisisRule, exactKeys, languageNote } from '../classification.js';
import { devicePlace, readResearchResponse, requestPlace, researchLabelLanguage, researchMessages, researchPlaceLabel, researchReader, researchSourceBlocks, readResearchSource, researchVerificationRequest, startSourceIcons, verifiedResearchResult, withSourceIcons } from '../research.js';
import { qaBudgetEnv } from '../qa-budget.js';
import { costLimitOf, createUsageMeter, MAGI_COST_GLOBAL, MAGI_COST_GLOBAL_LIMIT, MAGI_COST_IP_LIMIT, MAGI_COST_UNIT, magiCostKey, reserveUsageCost, usagePricing } from '../usage-cost.js';
import { sameSecret } from '../secret.js';
import { hex, utf8Length } from '../bytes.js';
// デプロイ時点の人格カード。wrangler がデプロイ時にバンドルへ取り込む（config/ai-models.json と同じ）。
// 取得できないときの最後の拠り所で、デプロイし直すたびにその時点の最新に入れ替わる
import bundledContext from '../../../data/magi-context.json';
import { getVersionHistory, versionHistoryMaxAge } from '../versions.js';
import { displayVersions, versionStyle } from '../version-history.js';

import { speechLanguage, speechParts, speechSign, speechVerify } from '../speech.js';
import { chatPrivacy, privacyFeatures, personalizationNote, withMemory } from '../privacy.js';

const ALLOWED_ORIGINS = ['https://tk.st', 'https://www.tk.st'];
// Native app shells (Capacitor/Ionic) and local dev all serve from a localhost
// origin fixed by the WebView — not spoofable from another web page — so we trust
// them like tk.st. Covers http/https/capacitor/ionic schemes. The MAGI mobile app
// (magi-app/) runs on https://localhost (capacitor.config iosScheme/androidScheme).
const APP_ORIGIN_RE = /^(https?|capacitor|ionic):\/\/localhost(:\d+)?$/;
const isAllowedOrigin = (o) => ALLOWED_ORIGINS.includes(o) || APP_ORIGIN_RE.test(o);
const utcDay = () => new Date().toISOString().slice(0, 10);
const requestIP = request => request.headers.get('CF-Connecting-IP') || 'unknown';
// 回数の制限に使う鍵。IPv6 は1回線に /64 がまるごと割り当てられ、その中のアドレスを替えるだけで別人として数えられるので、
// 先頭64ビット（/64）でまとめる。IPv4（IPv6 に埋めた ::ffff:a.b.c.d も）はそのまま。保存する IP（会話・リアクション）は変えない
function quotaKey(request) {
  const ip = requestIP(request);
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail = null] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === null ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  if (groups.length < 4 || groups.slice(0, 4).some(g => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

function corsHeaders(origin) {
  const allow = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
  };
}

// --- 統一エラー設計: stage 付きエンベロープ + request_id ---
// stage は auth / bad_request / rate_limit / persona_call / synthesizer_call / upstream / internal
// 作った段階とコードは、新契約のログに出してよい語として覚える（privateLog）。どちらもコードが決めた値で、本文を含まない
const STAGE_LOG_WORDS = new Set();
// 4.0 以前の配布済み APK へ返す案内。旧アプリは error.message をそのまま表示する（画面の言語を送らないので日英を並べる）
const APP_UPDATE_REQUIRED = 'このアプリは古いため使えなくなりました。https://tk.st/magi-app/android/ から最新版を入れてください。 / This app is too old. Please install the latest version from https://tk.st/magi-app/android/';
function stageError(stage, code, message, extra = {}) {
  STAGE_LOG_WORDS.add(stage).add(code);
  const e = new Error(message);
  e.envelope = { stage, code, message, ...extra };
  return e;
}
function toEnvelope(err, requestId) {
  if (err && err.envelope) return { ...err.envelope, request_id: requestId };
  return {
    stage: 'internal', code: 'internal_error', message: '内部エラーが発生しました',
    detail: String(err && err.message || err).slice(0, 200), request_id: requestId, retryable: false,
  };
}
function jsonResponse(body, cors, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers, ...cors },
  });
}
function httpError(status, envelope, requestId, cors) {
  return jsonResponse({ error: { ...envelope, request_id: requestId } }, cors, status);
}
// 評価用の予算ガード（qa-budget.js）。未設定なら何もしない。予算で止めたときはチャットと404で同じ409を返す。
// D1の失敗などはガードの判定ではないので、各入口の503（unavailable）に任せ、内部のメッセージを応答に出さない
async function qaGuard(env, sample, { requestId, cors, log }, unavailable) {
  if (!env.MAGI_QA_PLAN) return { env };
  try { return { env: await qaBudgetEnv(env, sample()) }; }
  catch (error) {
    const refused = error.message.startsWith('qa_budget_');
    log('qa_budget', refused ? error.message : 'failed');
    return { response: refused
      ? httpError(409, { stage: 'evaluation', code: error.message, message: '評価用の送信を停止しました', retryable: false }, requestId, cors)
      : unavailable() };
  }
}
function inputError(err, requestId, cors) {
  return httpError(err.envelope?.http_status || 400, err.envelope || {
    stage: 'bad_request', code: 'invalid_json', message: 'リクエストボディの JSON が不正です', retryable: false,
  }, requestId, cors);
}

// 報告と明示的に選んだ画像だけをメールへ渡す。本文・画像はログやDBに保存しない。
function bugReportImages(images) {
  const invalid = () => stageError('bad_request', 'invalid_report_images', '画像はPNG・JPEG・WebPを3枚まで、1枚5MB・合計10MB以内で添付してください', { retryable: false });
  if (images === undefined) return [];
  if (!Array.isArray(images) || images.length > 3) throw invalid();
  let total = 0;
  return images.map((image, index) => {
    if (!image || typeof image.content !== 'string' || image.content.length > 6990508
      || !['image/png', 'image/jpeg', 'image/webp'].includes(image.type)
      || image.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.content)) throw invalid();
    const bytes = b64Bytes(image.content);
    if (!bytes || bytes > 5 * 1048576 || (total += bytes) > 10 * 1048576) throw invalid();
    const head = atob(image.content.slice(0, 16));
    const type = head.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
      : head.startsWith('\xff\xd8\xff') ? 'image/jpeg'
      : head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' ? 'image/webp' : null;
    if (type !== image.type) throw invalid();
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[type];
    return { filename: `bug-report-${index + 1}.${extension}`, content: image.content };
  });
}
// ログには段階と HTTP 状態・例外の種類だけを出す（報告の本文・画像・宛先は出さない）。窓口の故障を wrangler tail で見つけるため
async function handleBugReport(request, env, { requestId, cors, log = () => {} }) {
  cors = { ...cors, 'Cache-Control': 'no-store' };
  let body;
  let attachments;
  try {
    body = await readJsonLimited(request, 14 * 1048576);
    attachments = bugReportImages(body.images);
    if (body.report_id !== undefined && (typeof body.report_id !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.report_id))) {
      throw stageError('bad_request', 'invalid_report_id', '報告の形式が不正です', { retryable: false });
    }
  }
  catch (error) { return inputError(error, requestId, cors); }
  if (typeof body.message !== 'string' || !body.message.trim() || Array.from(body.message).length > 2000) {
    return httpError(400, { stage: 'bad_request', code: 'invalid_report', message: '問題の内容を2000文字以内で入力してください', retryable: false }, requestId, cors);
  }
  if (!env.DB || !env.RESEND_API_KEY || !env.ALERT_FROM) {
    log('bug_report', 'unavailable');
    return httpError(503, { stage: 'internal', code: 'report_unavailable', message: '現在報告を送信できません。時間を置いてお試しください', retryable: true }, requestId, cors);
  }
  try {
    const day = utcDay();
    // 匿名の入口なので、IPごと5通・全体20通/日に制限する。Origin は名乗れるので、全体の上限は Resend の無料枠（100通/日）より
    // 十分に低くし、同じキーで送る残高切れ・上限の通知（sendAlert）の枠を報告で使い切らせない
    // 1つの文で両方を進める（全体の上限の後は、利用者の枠も書き換えない）
    if ((await countUpPair(env.DB, `bug-report:${quotaKey(request)}`, 'bug-report:global', day, 5, 20)).limited) {
      return httpError(429, { stage: 'rate_limit', code: 'report_limit', message: '送信の上限に達しました。時間を置いてお試しください', retryable: true }, requestId, cors);
    }
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
        ...(body.report_id ? { 'Idempotency-Key': `magi-bug:${body.report_id}` } : {}) },
      body: JSON.stringify({ from: env.ALERT_FROM, to: ['magi@tk.st'], subject: '[MAGI] バグ報告',
        text: `MAGIのバグ報告\n\n${body.message.trim()}`, ...(attachments.length ? { attachments } : {}) }),
    });
    // 本文は使わないので取り消す（接続を残さない）
    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      log('bug_report', 'failed', 'HTTP ' + response.status);
      return httpError(503, { stage: 'internal', code: 'report_failed', message: '送信できませんでした。時間を置いて再試行してください', retryable: true }, requestId, cors);
    }
    return jsonResponse({ ok: true, images: attachments.length }, cors);
  } catch (error) {
    log('bug_report', 'failed', error && error.name || 'Error');
    return httpError(503, { stage: 'internal', code: 'report_failed', message: '送信できませんでした。時間を置いて再試行してください', retryable: true }, requestId, cors);
  }
}

// Content-Length が無い場合も、JSON を展開する前に読み取り量を制限する。
// signal（省略できる）で止めたら、読み取り中の reader を止める（待つ Promise を打ち切るだけでは読み取りが残る）
const tooLarge = () => stageError('bad_request', 'request_too_large', 'リクエストサイズが上限を超えています', { http_status: 413, retryable: false });
async function readJsonLimited(request, maxBytes, signal = null, metrics = null) {
  if (Number(request.headers.get('Content-Length')) > maxBytes) throw tooLarge();
  if (!request.body) throw stageError('bad_request', 'invalid_json', 'リクエストボディがありません', { retryable: false });
  const reader = request.body.getReader();
  const onAbort = () => { reader.cancel().catch(() => {}); };
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const dec = new TextDecoder();
  let size = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw tooLarge(); }
      text += dec.decode(value, { stream: true });
    }
    if (metrics) metrics.bytes = size;
    const body = JSON.parse(text + dec.decode());
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid body');
    return body;
  } finally { signal?.removeEventListener('abort', onAbort); reader.releaseLock(); }
}

function checkText(text, maxChars, counters) {
  if (text.length > maxChars) throw stageError('bad_request', 'text_too_long', `本文は ${maxChars} 文字までです`, { retryable: false });
  counters.text += text.length;
  if (counters.text > DEFAULTS.input.history_max_chars) throw stageError('bad_request', 'history_too_long', '会話の履歴が文字数の上限を超えています', { retryable: false });
}


// rate_limit の (key, period) の数を1つ進めて返す。limit に達していたら進めずに null を返す
// （上限後はカウンターを書き換えず、同時リクエストにも原子的に制限を掛ける）。
// 回数制限（IP・全体・リアクション）と、通知メールの「今日はもう送った」印（limit = 1）に使う。
async function countUp(db, key, period, limit) {
  if (!(limit > 0)) return null; // 上限 0 は「止める」。行が無いときの最初の1回も通さない
  const row = await db.prepare(`INSERT INTO rate_limit (ip, day, count) VALUES (?1, ?2, 1)
    ON CONFLICT(ip, day) DO UPDATE SET count = count + 1 WHERE count < ?3 RETURNING count`)
    .bind(key, period, limit).first();
  return row ? row.count : null;
}

// 利用者と全体の回数を1つの文で一緒に進める（SQLite の1文は原子的。2回目の書き込みの失敗で、片方だけ進んだまま断らない）。
// どちらかが上限なら、どちらも進めずに上限の側（'ip' か 'global'）を返す。利用者の上限を先に判定する
// step は一度に進める量（通常チャットは MAGIトークンの予約分。上限より下なら step を足して上限を少し超えてよい）
async function countUpPair(db, key, globalKey, period, limit, globalLimit, step = 1) {
  if (limit > 0 && globalLimit > 0) {
    const { results } = await db.prepare(`INSERT INTO rate_limit (ip, day, count)
      SELECT k, ?3, ?6 FROM (SELECT ?1 AS k UNION ALL SELECT ?2)
      WHERE COALESCE((SELECT count FROM rate_limit WHERE ip = ?1 AND day = ?3), 0) < ?4
        AND COALESCE((SELECT count FROM rate_limit WHERE ip = ?2 AND day = ?3), 0) < ?5
      ON CONFLICT(ip, day) DO UPDATE SET count = count + ?6 RETURNING ip, count`)
      .bind(key, globalKey, period, limit, globalLimit, step).all();
    const mine = (results || []).find(r => r.ip === key);
    if (mine) return { count: mine.count };
  }
  if (!(limit > 0)) return { limited: 'ip' };
  const row = await db.prepare('SELECT count FROM rate_limit WHERE ip = ?1 AND day = ?2').bind(key, period).first();
  return { limited: (row ? row.count : 0) >= limit ? 'ip' : 'global' };
}

// countUpPair で進めた1回を、利用者と全体の両方から1つの文で戻す（実際には上流へ送らずに終わった分だけに使う）
function countDownPair(db, key, globalKey, period) {
  return db.prepare('UPDATE rate_limit SET count = count - 1 WHERE day = ?3 AND ip IN (?1, ?2) AND count > 0')
    .bind(key, globalKey, period).run();
}

// countUpPair で予約した分を、実際に使った量に合わせる（delta は使った量 − 予約した量。0 より下げない）。
// 上限は確かめない。予約の時点で残りがあった会話は、最後まで答える
async function settlePair(db, key, globalKey, period, delta) {
  return db.prepare('UPDATE rate_limit SET count = MAX(0, count + ?3) WHERE day = ?4 AND ip IN (?1, ?2)')
    .bind(key, globalKey, delta, period).run();
}

function readRateCount(db, key, day) {
  return db.prepare('SELECT count FROM rate_limit WHERE ip = ?1 AND day = ?2').bind(key, day).first();
}

// 統合1回の最小の予約額。ライトとダークの高いほう（いまの単価で約0.81円）。出力の上限いっぱいと、
// どの統合にも入る固定の指示（骨格・役割（討議・採決・高速の長いほう）・統合人格のカード・口調の決まり）だけを見込む。
// 質問・履歴・ページ一覧などは含めない
function costHeadroom(snapshot) {
  const at = Date.now();
  const role = [SYNTHESIZER.role.chat, SYNTHESIZER.role.magi, FAST_REPLY.role].reduce((a, b) => b.length > a.length ? b : a);
  const messages = [
    { role: 'system', content: withCard({ ...SYNTHESIZER, system_prompt: SYNTHESIZER.system_prompt + '\n' + role },
      personaCards.cards, PERSONA_CONTEXT.synth_header).system_prompt },
    { role: 'system', content: SYNTHESIZER.voice_rules },
  ];
  return Math.max(...[DEFAULTS.models.synthesizer, DEFAULTS.models.synthesizer_dark]
    .map(cfg => reserveUsageCost(snapshot, cfg.provider, { model: cfg.model, max_tokens: cfg.max_tokens, messages }, at)));
}

// 残額が統合1回の予約額を下回ったら、その日の上限に達したと扱う（limited・globalFull）。
// 予約は残額に収まるときしか通らず、精算はふつう予約より少なく戻すので、「使った額 ≥ 上限」にはまず届かない。
// その基準では、入口を通った会話が分類・3人格の分だけ払って統合の予約で断られ、利用量の表示・全体上限の通知も出ない。
// 入口（通常チャットと404の続き）・/magi2/usage・全体上限の通知はこの判定にそろえる。
async function readCostBalance(db, ip, day, log, ctx) {
  const [row, global, snapshot] = await Promise.all([readRateCount(db, magiCostKey(ip), day), readRateCount(db, MAGI_COST_GLOBAL, day),
    usagePricing(db, log, ctx)]);
  const used = row?.count ?? 0, globalUsed = global?.count ?? 0, headroom = costHeadroom(snapshot);
  const ipFull = MAGI_COST_IP_LIMIT - used < headroom, globalFull = MAGI_COST_GLOBAL_LIMIT - globalUsed < headroom;
  return { used, globalUsed, ipFull, globalFull, limited: ipFull ? 'ip' : globalFull ? 'global' : null };
}

async function startCostMeter(db, ip, day, log, ctx) {
  const key = magiCostKey(ip);
  return createUsageMeter({
    snapshot: await usagePricing(db, log, ctx), log,
    // countUpPair の比較は <。今回の予約を含めて上限を超えない値にする。
    reserve: step => countUpPair(db, key, MAGI_COST_GLOBAL, day, MAGI_COST_IP_LIMIT - step + 1, MAGI_COST_GLOBAL_LIMIT - step + 1, step),
    settle: delta => settlePair(db, key, MAGI_COST_GLOBAL, day, delta),
  });
}

// 登録（react:）と取り消し（react-remove:）は別の枠で数える。登録の上限に達しても、トークンで所有を示す取り消しは止めない
// 日次の上限に達した利用者は、分ごとの行にも書かない（読むだけで断る。連打のたびに D1 へ書き込まない）。
// 利用者の日次とサイト全体の日次（登録と取り消しの合計）は一緒に進め、多数の IP からの連打でも D1 の書き込みの無料枠を使い切らない
async function consumeReactionLimit(db, op, ip, now) {
  const key = (op === 'remove' ? 'react-remove:' : 'react:') + ip, day = now.slice(0, 10), limits = DEFAULTS.reactions;
  const exceeded = () => stageError('rate_limit', 'reaction_limit_exceeded', 'リアクションの利用上限に達しました。時間を置いてお試しください', { http_status: 429, retryable: true });
  if (((await readRateCount(db, key, day))?.count ?? 0) >= limits.daily_limit) throw exceeded();
  if (await countUp(db, key, now.slice(0, 16), limits.minute_limit) == null) throw exceeded();
  if ((await countUpPair(db, key, 'react:global', day, limits.daily_limit, limits.global_daily_limit)).limited) throw exceeded();
}

// --- マルチモーダル入力（画像）---
// message.content は文字列のほか、OpenAI 互換のパート配列
// [{type:'text',text}, {type:'image_url',image_url:{url}}] を受け付ける。
// 画像は data: URL のみ許可する（外部 URL を許すと Worker を踏み台にした
// 任意フェッチになるため）。許容 MIME は正規表現側で固定。
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const b64Bytes = (b64) => Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

function normaliseImagePart(part, counters) {
  const url = part && part.image_url && typeof part.image_url.url === 'string' ? part.image_url.url.trim() : '';
  const m = DATA_IMAGE_RE.exec(url);
  if (!m) throw stageError('bad_request', 'invalid_image', '画像は data:image/(png|jpeg|webp|gif);base64,… 形式のみ受け付けます', { retryable: false });
  const bytes = b64Bytes(m[1]);
  if (m[1].length % 4 !== 0) throw stageError('bad_request', 'invalid_image', '画像の base64 が不正です', { retryable: false });
  if (bytes > DEFAULTS.vision.max_image_bytes) {
    throw stageError('bad_request', 'image_too_large', `画像は1枚あたり ${Math.round(DEFAULTS.vision.max_image_bytes / 1048576)}MB までです`, { retryable: false });
  }
  if (++counters.total > DEFAULTS.vision.max_images_total) {
    throw stageError('bad_request', 'too_many_images', `画像は1リクエストあたり ${DEFAULTS.vision.max_images_total} 枚までです`, { retryable: false });
  }
  counters.imageBytes += bytes;
  if (counters.imageBytes > DEFAULTS.vision.max_total_bytes) throw stageError('bad_request', 'images_too_large', '画像の合計サイズは8MBまでです', { retryable: false });
  return { type: 'image_url', image_url: { url } };
}

// 添付ファイルのパート {type:'attachment', name, text, truncated?, omitted?}。本文は画面がファイルから取り出した文字で、
// 本文の上限とは別に、履歴を含めた1リクエストの合計を ATTACHMENTS.max_chars に収める。omitted は本文を省いた古い添付
function normaliseAttachmentPart(part, counters) {
  const invalid = () => { throw stageError('bad_request', 'invalid_attachment', '添付ファイルの形式が不正です', { retryable: false }); };
  if (Object.keys(part).some(k => !['type', 'name', 'text', 'truncated', 'omitted'].includes(k))) invalid();
  if (typeof part.name !== 'string' || part.name.length > ATTACHMENTS.name_max_chars || typeof part.text !== 'string'
    || (part.truncated !== undefined && typeof part.truncated !== 'boolean') || (part.omitted !== undefined && typeof part.omitted !== 'boolean')) invalid();
  if (!part.name.trim() || (part.omitted ? part.text : !part.text.trim())) invalid();
  // 制御文字を落として名前や本文が空になったものは、履歴に残っても以後の会話を止めないよう、名前を 'file'・本文を省いた扱いにする
  const name = part.name.replace(queryControls, '').trim() || 'file', clean = part.text.replace(replyControls, '');
  const omitted = part.omitted || !clean.trim(), text = omitted ? '' : clean;
  counters.attachment += text.length;
  if (counters.attachment > ATTACHMENTS.max_chars) {
    throw stageError('bad_request', 'attachments_too_large', `添付ファイルの文字は合計 ${ATTACHMENTS.max_chars} 文字までです`, { retryable: false });
  }
  return { type: 'attachment', name, text, ...(part.truncated && !omitted ? { truncated: true } : {}), ...(omitted ? { omitted: true } : {}) };
}

// 1メッセージを検証し {role, content} に正規化する。
// クライアントは表示用の付加キー（mid / debate / reactions）を持つ履歴をそのまま送ってくる。
// assistantのdebateはopinionsとして人格ごとの履歴に使い、clarifyは直後の回答の分類にだけ使う。
// 上流の生成APIへはroleとcontentしか送らない（requestBody）。
function normaliseMessage(m, counters) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) {
    throw stageError('bad_request', 'invalid_message_shape', '各 message は role:"user"|"assistant" が必要です', { retryable: false });
  }
  if (typeof m.content === 'string') {
    // 画面・旧APKが保存した長い回答でも会話を続けられるよう、送り直す本文はここでも上限に収める。
    if (m.role === 'assistant') m = { ...m, content: classifySlice(m.content, DEFAULTS.input.assistant_max_chars) };
    checkText(m.content, m.role === 'user' ? DEFAULTS.input.user_max_chars : DEFAULTS.input.assistant_max_chars, counters);
    if (!m.content.trim()) throw stageError('bad_request', 'empty_content', 'メッセージが空です', { retryable: false });
    if (m.role === 'assistant' && m.mode === 'fast' && PERSONAS.some(p => p.codename === m.speaker)) {
      return { role: 'assistant', content: m.content, speaker: m.speaker };
    }
    const opinions = m.role === 'assistant' && m.mode !== 'fact' ? normaliseDebate(m.debate) : null;
    if (opinions) for (const text of Object.values(opinions)) checkText(text, DEFAULTS.persona_history_max_chars, counters);
    const magi = m.role === 'assistant' && m.mode === 'magi' ? cleanMagiHistory(m.magi) : null;
    const clarify = m.role === 'assistant' && m.mode !== 'magi' && m.mode !== 'fact' ? cleanClarification(m.clarify) : null;
    return { role: m.role, content: m.content, ...(opinions ? { opinions } : {}), ...(magi ? { magi } : {}), ...(clarify ? { clarify } : {}) };
  }
  // 画像・添付を含められるのは user メッセージのみ。パートは本文1つ＋画像と添付のそれぞれの上限まで
  if (m.role !== 'user' || !Array.isArray(m.content) || m.content.length === 0
    || m.content.length > 1 + DEFAULTS.vision.max_images_per_message + ATTACHMENTS.max_per_message) {
    throw stageError('bad_request', 'invalid_message_shape', '各 message の content は文字列、または user のパート配列が必要です', { retryable: false });
  }
  let images = 0, attachments = 0;
  const parts = m.content.map((part) => {
    if (part && part.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part && part.type === 'image_url') {
      if (++images > DEFAULTS.vision.max_images_per_message) {
        throw stageError('bad_request', 'too_many_images', `画像は1メッセージあたり ${DEFAULTS.vision.max_images_per_message} 枚までです`, { retryable: false });
      }
      return normaliseImagePart(part, counters);
    }
    if (part && part.type === 'attachment') {
      if (++attachments > ATTACHMENTS.max_per_message) {
        throw stageError('bad_request', 'too_many_attachments', `添付ファイルは1メッセージあたり ${ATTACHMENTS.max_per_message} 件までです`, { retryable: false });
      }
      return normaliseAttachmentPart(part, counters);
    }
    throw stageError('bad_request', 'invalid_part', 'content のパートは {type:"text"}・{type:"image_url"}・{type:"attachment"} のみです', { retryable: false });
  });
  checkText(parts.filter(p => p.type === 'text').map(p => p.text).join('\n'), DEFAULTS.input.user_max_chars, counters);
  if (!images && !attachments && !parts.some(p => p.type === 'text' && p.text.trim())) {
    throw stageError('bad_request', 'empty_content', 'メッセージが空です', { retryable: false });
  }
  return { role: m.role, content: parts };
}

// パート配列から本文テキスト / 画像パートだけを取り出す
const contentText = (c) => typeof c === 'string' ? c : c.filter(p => p.type === 'text').map(p => p.text).join('\n').trim();
const contentImages = (c) => typeof c === 'string' ? [] : c.filter(p => p.type === 'image_url');
// 画像があれば「画像＋テキスト」のパート配列を、無ければ素の文字列を返す
const withImages = (text, images) => images.length ? [...images, { type: 'text', text }] : text;
// 添付は上流へ送る会話では見出し付きの文字に開き（共有資料と同じく JSON に入れて、本文から区切りを偽れないようにする）、
// 分類・検索語・予測に使う会話からは外して件数だけを持つ。どちらも添付の無い発言はそのまま返す
const contentAttachments = (c) => typeof c === 'string' ? [] : c.filter(p => p.type === 'attachment');
function expandAttachments(m) {
  const files = contentAttachments(m.content);
  if (!files.length) return m;
  return { ...m, content: prependText(dataNote(ATTACHMENTS.header, files.map(({ type, ...file }) => file)), withImages(contentText(m.content), contentImages(m.content))) };
}
function withoutAttachments(m) {
  const files = contentAttachments(m.content);
  if (!files.length) return m;
  return { ...m, content: withImages(contentText(m.content), contentImages(m.content)), attachments: files.map(file => file.name) };
}

// 人格が答えられなかった回に、画面のカードへ出す印（persona イベントの absent:true と一緒に送る）
const PERSONA_ABSENT = '[NO RESPONSE]';

// 過去の回の各人格の意見。画面は履歴の assistant に debate（{ codename: { round1, round2, followups } }）を付けて送ってくる。
// followups は統合人格が聞き返した第3回以降（[{ round, ask, text }]。聞かれた回だけ）。
// いちばん新しい意見を優先し、届かなかった回（'…'）や欠席の印は使わない。知らない人格名や文字列以外は捨てる
function normaliseDebate(debate) {
  if (!debate || typeof debate !== 'object') return null;
  const usable = (t) => typeof t === 'string' && t.trim() && t.trim() !== '…' && t.trim() !== PERSONA_ABSENT;
  const out = {};
  for (const p of PERSONAS) {
    const d = debate[p.codename];
    if (!d || typeof d !== 'object') continue;
    const later = Array.isArray(d.followups) ? d.followups.map(f => f && f.text).reverse() : [];
    const text = [...later, d.round2, d.round1].find(usable);
    if (text) out[p.codename] = classifySlice(text.trim(), DEFAULTS.persona_history_max_chars);
  }
  return Object.keys(out).length ? out : null;
}

// content（文字列かパート配列）同士をつなぐ / 頭に文を足す
const toParts = (c) => typeof c === 'string' ? [{ type: 'text', text: c }] : c;
const joinContent = (a, b) => typeof a === 'string' && typeof b === 'string' ? `${a}\n\n${b}` : [...toParts(a), ...toParts(b)];
const prependText = (text, c) => typeof c === 'string' ? text + c : [{ type: 'text', text }, ...c];

// 人格1人ぶんの会話の履歴を組む。3人格は一人の人間の中の面なので、記憶は共有する（過去の回のことは全員が知っている）。
// ただし渡し方を分ける。
//   - その人格自身の過去の意見 → assistant（自分の発言として、口調と立場を引き継ぐ）
//   - 他の2人格の過去の意見と、統合人格（Shinya Takeda）の過去の回答 → 次の user 発言の頭に、誰の言葉かを書いた
//     見出しを付けて文脈として渡す（自分の発言と取り違えて、他の面の口調を引き継がないように）
// 自分の意見が無い回（古い履歴・欠席した回）は user が続くので、同じ役割が続いたら1つにまとめる。
const personaLabel = (p) => `${p.codename}（${p.name}）`;
function personaThread(codename, history, lastContent) {
  const out = [];
  let recap = null; // 直前の回の、他の面の意見と統合の回答（次の user 発言の頭に付ける）
  const push = (role, content) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = joinContent(last.content, content);
    else out.push({ role, content });
  };
  // 利用者の発言には毎回見出しを付ける（見出しが無いと、利用者に直接答える本人として書きやすい）
  const withRecap = (c) => prependText(`${recap || ''}〔ユーザーの今回の発言〕\n`, c);
  for (const m of history) {
    if (m.role === 'user') { push('user', withRecap(m.content)); recap = null; continue; }
    // 個別回答を統合人格の発言にしない。ほかの人格には、話した本人の名前を添える。
    if (m.speaker) {
      if (m.speaker === codename) push('assistant', m.content);
      else recap = '〔前回の個別回答 ' + m.speaker + '〕\n' + contentText(m.content) + '\n\n';
      continue;
    }
    const own = m.opinions && m.opinions[codename];
    if (own) push('assistant', own);
    const others = PERSONAS.filter(p => p.codename !== codename && m.opinions && m.opinions[p.codename]);
    recap = (others.length
      ? `〔前回、${others.map(personaLabel).join('と')}が言ったこと〕\n${others.map(p => `- ${personaLabel(p)}: ${m.opinions[p.codename]}`).join('\n')}\n\n`
      : '')
      + `〔前回、3つの面の議論をまとめて Shinya Takeda が答えたこと〕\n${magiHistoryNote(m.magi)}${contentText(m.content)}\n\n`;
  }
  push('user', withRecap(lastContent));
  return out;
}

// 「120文字以内」の指定を数えて、末尾に「（109文字）」「(98 characters)」と書き足すモデルがある（以前のGeminiで確認）。
// プロンプトでも止めているが、書かれたときはここで落とす
const stripCharCount = (text) => text.replace(/\s*[（(]\s*\d+\s*(?:文字|字|characters?|chars?)\s*[）)]\s*$/i, '').trim();

// 画面がカードに名前を出すのに、頭へ自分の名前の見出し（【BALTHASAR-2】・**Humanist（BALTHASAR-2）**:・Humanist：など）を
// 付けるモデルがある（Haikuで確認。プロンプトで止めても残る）。自分の名前の見出しだけを落とし、本文の「Humanistとして」は残す
const ownHeaderPattern = (p) => {
  const id = `(?:${[p.codename, p.name].map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
  const named = `${id}(?:\\s*[（(]\\s*${id}\\s*[)）])?`;
  return new RegExp(`^\\s*(?:【\\s*${named}\\s*】(?:\\s*[（(]\\s*${id}\\s*[)）])?|\\*\\*\\s*${named}\\s*\\*\\*|[[［]\\s*${named}\\s*[\\]］]|${named}\\s*(?=[:：]))\\s*[:：]?\\s*`, 'i');
};
const stripOwnHeader = (text, p) => text.replace(ownHeaderPattern(p), '').trim() || text;

// 会社ごとの呼び出し方の違いはここに閉じる（値は personas.js の DEFAULTS.models）。
function requestBody(cfg, { messages, stream, temperature, response_format }) {
  const sampling = { temperature: temperature != null ? temperature : DEFAULTS.temperature, top_p: DEFAULTS.top_p };
  // 上流へは role と content だけを送る（履歴に付けて持ち回っている opinions などは落とす）
  const base = { model: cfg.model, stream: !!stream, messages: messages.map(({ role, content }) => ({ role, content })) };
  switch (cfg.provider) {
    case 'openai':
      // reasoning_effort は省略すると medium になるので、非推論でも必ず送る。
      // temperature / top_p は非推論のときだけ受け付けられる（推論ありで送ると "Unsupported value" で 400）
      return {
        ...base, reasoning_effort: cfg.reasoning_effort, max_completion_tokens: cfg.max_tokens,
        ...(cfg.reasoning_effort === 'none' ? sampling : {}),
        ...(response_format ? { response_format, store: false } : {}),
      };
    case 'deepseek':
      // 推論の入り切りは thinking で明示する（省略すると推論あり）。推論ありだと temperature は黙って無視される
      return cfg.reasoning_effort === 'none'
        ? { ...base, thinking: { type: 'disabled' }, max_tokens: cfg.max_tokens, ...sampling }
        : { ...base, thinking: { type: 'enabled' }, reasoning_effort: cfg.reasoning_effort, max_tokens: cfg.max_tokens };
    case 'anthropic': {
      const system = [], turns = [];
      for (const { role, content } of base.messages) {
        if (role === 'system') { system.push(content); continue; }
        if (!['user', 'assistant'].includes(role)) throw stageError('internal', 'invalid_role', '上流の役割が不正です', { retryable: false });
        if (!turns.length && role === 'assistant') continue;
        // Anthropic は空白だけの text を受け付けないので落とす（入口は画像に空の text が付くのを許している）
        const parts = (typeof content === 'string' ? [{ type: 'text', text: content }] : content).flatMap(part => {
          if (part.type === 'text') return part.text.trim() ? [{ type: 'text', text: part.text }] : [];
          // 本体は入口（DATA_IMAGE_RE）で検査済みなので、数MBの base64 は走査し直さず形式だけ見る
          const url = part.image_url?.url || '', image = /^data:(image\/(?:png|jpeg|webp|gif));base64,(?=.)/.exec(url);
          if (!image) throw stageError('internal', 'invalid_image', '上流の画像が不正です', { retryable: false });
          return [{ type: 'image', source: { type: 'base64', media_type: image[1], data: url.slice(image[0].length) } }];
        });
        if (!parts.length) continue;
        if (turns.at(-1)?.role === role) turns.at(-1).content.push(...parts);
        else turns.push({ role, content: parts });
      }
      // reasoning_effort の 'none' は推論なし（effort は最低の low）、それ以外は適応的推論をその強さで。
      // system は自動ではキャッシュされないので末尾に目印を付ける（同じ人格の R1・R2・聞き返しで読み出せる。
      // 512トークン未満は黙って対象外になり、費用もかからない）
      const thinking = cfg.reasoning_effort === 'none' ? 'disabled' : 'adaptive';
      return { model: cfg.model, stream: !!stream, max_tokens: cfg.max_tokens,
        ...(system.length ? { system: [{ type: 'text', text: system.join('\n\n'), cache_control: { type: 'ephemeral' } }] } : {}), messages: turns,
        thinking: { type: thinking }, output_config: { effort: thinking === 'disabled' ? 'low' : cfg.reasoning_effort,
          ...(response_format ? { format: { type: 'json_schema', schema: anthropicSchema(response_format.json_schema.schema) } } : {}) },
      };
    }
    default:
      throw stageError('internal', 'unknown_provider', `未知の呼び出し先です: ${cfg.provider}`, { retryable: false });
  }
}

// 認証の付け方も会社ごとに違う。
const requestHeaders = (provider, key) => ({ 'Content-Type': 'application/json', ...(provider === 'anthropic'
  ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { 'Authorization': `Bearer ${key}` }) });

// Anthropic の停止理由を OpenAI の finish_reason に揃える（非ストリームとストリームで共通）。
const ANTHROPIC_STOP = { end_turn: 'stop', max_tokens: 'length', refusal: 'content_filter' };
const anthropicStop = (reason) => ANTHROPIC_STOP[reason] || reason || null;

// ストリームの data 行1つを { done, finish, delta } に読む。finish は OpenAI の finish_reason に揃える。
function streamEvent(provider, payload) {
  if (payload === '[DONE]' && provider !== 'anthropic') return { done: true };
  let data;
  try { data = JSON.parse(payload); }
  catch (_) { throw stageError('synthesizer_call', 'invalid_stream', '統合応答の形式が不正です', { retryable: true }); }
  if (data.error) throw stageError('synthesizer_call', 'stream_error', '統合応答の途中でエラーが発生しました', { retryable: true });
  if (provider === 'anthropic') return {
    done: data.type === 'message_stop',
    finish: data.type === 'message_delta' ? anthropicStop(data.delta?.stop_reason) : null,
    delta: data.type === 'content_block_delta' && data.delta?.type === 'text_delta' ? data.delta.text : null,
  };
  const choice = data.choices?.[0];
  return { finish: choice?.finish_reason, delta: choice?.delta?.content };
}

// 呼び出し本文の切り出しを使う監視も同じ変換を通す。元の制約は受信側で検査する。
function anthropicSchema(value) {
  if (Array.isArray(value)) return value.map(anthropicSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !['maxItems', 'minItems', 'maxLength', 'minLength', 'minimum', 'maximum'].includes(key))
    .map(([key, child]) => [key, anthropicSchema(child)]));
}

// MAGIトークンの重み（ざっくりした利用量。DEFAULTS.tokens）。Web検索のツールを付けた呼び出しは web、
// 出力上限の大きい本体の呼び出しは main、短い補助の呼び出しは aux
function magiTokenWeight(cfg, body) {
  const t = DEFAULTS.tokens;
  if (Array.isArray(body && body.tools) && body.tools.length) return t.web;
  return (cfg.max_tokens || 0) >= t.main_min_output ? t.main : t.aux;
}

// 上流へのPOSTは通常の呼び出しとWeb検索で共通にする（認証・予算の予約・使用量の観測・課金障害の通知）。
// 再試行と応答の解析は用途ごとに呼び出し側が持つ。キーが無いときは missingKey() の例外を投げる。
async function postUpstream(env, cfg, { body, smallerBody, onRequestBody, endpoint = PROVIDERS[cfg.provider].endpoint, stream, signal, missingKey }) {
  const key = env[PROVIDERS[cfg.provider].key];
  if (!key) throw missingKey();
  // 止めた後は予算を予約しない（503 の本文を読む間に止まった再試行などで、送らない呼び出しの分を台帳に積まない）。
  // fetch も同じ signal で中断の例外を投げるので、呼び出し側の扱いは変わらない
  if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
  if (env.qaReserve) await env.qaReserve(cfg.provider, body);
  // 通常チャットだけが数え先（env.magiTokens）を持つ。送った時点で数える（応答の前に止めても、上流は受け取って課金しうる。
  // 応答を待たずに止めるのを繰り返して、上限を使わずに呼び出せないようにする）
  if (env.magiTokens) env.magiTokens.used += magiTokenWeight(cfg, body);
  const send = value => {
    onRequestBody?.(value);
    return fetch(endpoint, { method: 'POST', headers: requestHeaders(cfg.provider, key), body: JSON.stringify(value), signal });
  };
  const res = env.usageMeter ? await env.usageMeter.fetch(cfg.provider, body, stream, send, signal, smallerBody) : await send(body);
  if (typeof env.evalObserve === 'function') env.evalObserve(cfg.provider, cfg.model, res.clone(), !!stream);
  // 失敗は残高切れ・キーの失効でないかを見る（本文は呼び出し側も読むので複製を渡す）
  // 本文の分類を待つ。先に戻ると呼び出し側がabortし、複製した本文も読めなくなる。
  // メールの送信はフック内のwaitUntilで行うので、ここでは待たない。
  if (!res.ok && env.onUpstreamError) await env.onUpstreamError(cfg.provider, res.clone(), { signal });
  return res;
}

// replyLimitは非streamのAnthropicを読み替える前の本文にも上限を掛ける（{ bytes, ms }）。
async function callModel({ env, messages, cfg, stream, signal, temperature, response_format, replyLimit = null }) {
  const body = requestBody(cfg, { messages, stream, temperature, response_format });
  if ((env.usageMeter || typeof env.evalObserve === 'function') && stream && cfg.provider !== 'anthropic') body.stream_options = { include_usage: true };
  const res = await postUpstream(env, cfg, { body, stream, signal,
    missingKey: () => stageError('internal', 'missing_api_key', `${PROVIDERS[cfg.provider].key} が未設定です`, { retryable: false }) });
  // 非ストリームは既存の読み取りへ正規化し、thinkingは一度も履歴へ入れない。
  // 観測には正規化前の応答を渡すので、評価用の使用量は元の形で残る。
  if (res.ok && cfg.provider === 'anthropic' && !stream) {
    const raw = replyLimit ? await readLimited(res, replyLimit.bytes, signal, replyLimit.ms) : null;
    // 上限付きの読み取りは中断でも途中の本文を返すので、解析の失敗より先に中断として返す。
    if (replyLimit && signal?.aborted) throw searchFailure('cancelled');
    const data = replyLimit ? JSON.parse(raw) : await res.json();
    const reason = anthropicStop(data.stop_reason);
    const text = (data.content || []).filter(block => block.type === 'text').map(block => block.text).join('');
    return Response.json({ choices: [{ finish_reason: reason, message: { content: reason === 'content_filter' ? '' : text } }],
      usage: { ...data.usage, total_tokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0) } });
  }
  return res;
}

// --- 上流の会社の残高切れ・キーの失効をメールで知らせる ---
// 1人格の失敗は欠席（[NO RESPONSE]）として黙って進むので、チャージを使い切っても画面からは気づきにくい。
// 401・402・403 と、残高や枠の不足を示す 429 を拾う（ただの回数制限の 429 は拾わない）。
// 同じ会社・同じ状態は UTC の1日に1通（rate_limit の行を「送った」印に使う）。
// 宛先と送り元は secret（RESEND_API_KEY・ALERT_TO・ALERT_FROM）。どれかが無ければログに出すだけ。ALERT_TO はカンマ区切りで複数書ける。
const PROVIDER_NAMES = { openai: 'OpenAI', deepseek: 'DeepSeek', anthropic: 'Anthropic', typesafe: 'TypeSafe AI', fishaudio: 'Fish Audio' };
const PROVIDER_ROLES = {
  openai: 'OpenAI（CASPER-3・ライトの統合・討議判定の答え直し・ページ選び。統合と補助の役割の答え直しにも使用）',
  deepseek: 'DeepSeek（MELCHIOR-1）',
  anthropic: 'Anthropic（BALTHASAR-2・ダークの統合・両テーマの討議判定・タイトル・次の質問の予測・議題化。統合は本文の表示前に限りOpenAIで一度答え直す）',
  typesafe: 'TypeSafe AI（Jev。発言の分類・初回の言語判定・サイト内検索）',
  fishaudio: 'Fish Audio（統合人格の回答の読み上げ）',
};
// 外部APIの英語の本文をメールへ流さず、日本語の説明と調査用の識別子だけを載せる。
function upstreamFailureText(status, body = '') {
  const reasons = {
    credit_balance_exhausted: '利用残高を使い切りました。',
    insufficient_quota: '利用枠または残高が不足しています。',
    billing_hard_limit_reached: '課金額の上限に達しました。',
  };
  const code = Object.keys(reasons).find(value => body.includes(value));
  const states = { 200: '応答内のエラー', 401: '認証失敗', 402: '支払い・残高の問題', 403: 'アクセス拒否', 429: '利用枠・残高の不足' };
  return [`HTTP ${status}（${states[status] || '外部サービスのエラー'}）`,
    code ? `原因: ${reasons[code]}\nエラー識別子: ${code}` : '残高・利用枠、APIキーの有効期限と権限を確認してください。',
  ].join('\n');
}
async function alertUpstream(env, log, provider, res, ctx, signal) {
  // 判定に使う先頭500バイト（エラー本文はASCIIのJSONなので500文字）だけを最大2秒で読む（届いた部分とHTTPコードだけで判定する）。
  // 複製のcancelは元の本文が閉じるまで終わらないことがあるので、その完了は待たない。
  const body = await billingFailureBody(res, provider, 500, signal);
  if (body === null) return;
  const detail = env.privateChat ? '上流エラーの本文は非表示です。' : body;
  log('upstream_alert', provider, res.status, detail.slice(0, 200));
  const task = sendAlert(env, log, `alert:${provider}:${res.status}`, `[MAGI] ${PROVIDER_NAMES[provider] || provider} の呼び出しが HTTP ${res.status} で失敗しています`, [
    `MAGI（magi2）で、${PROVIDER_ROLES[provider] || provider} の API の呼び出しが失敗しています。`,
    '',
    upstreamFailureText(res.status, env.privateChat ? '' : body),
    '',
    '残高の不足（チャージ切れ）か、キーの失効・権限の問題の可能性があります。',
    provider === 'typesafe'
      ? '言語の判定は手元の規則に切り替えて、会話は続けます（英字の混ざった日本語に、他の言語で答えることがあります）。'
      : provider === 'fishaudio'
        ? '読み上げは画面に「読み上げできませんでした」と返します。有料のモデルへは切り替えません（無料版の公正利用の超過もこの形で届くことがあります）。'
        : 'この会社の人格は「応答なし」として、残りの人格で答え続けます。',
    '同じ会社・同じ状態のメールは、世界協定時（UTC）の1日に1通です。',
  ]);
  // 本文の判定は呼び出し側が待ち、メールの送信だけを裏で続ける。
  ctx.waitUntil(task.catch(e => log('upstream_alert', 'failed', e && e.message)));
}

// 通知メールを送る。key ごとに UTC の1日に1通（rate_limit に key の行を「送った」印として作る）。
// 送れなかったら印を消し、次の機会にまた試す。secret が無ければログに出すだけ。
// signal（省略できる）で止められる：印を取る前に止まっていれば何もしない。印を取った後に止まったら Resend を呼ばずに
// 印を消す。送信の途中で止まったら送信を中止して印を消す（D1 の後始末は止めずに最後まで行う）
// signal を渡さない通知（ctx.waitUntil に任せるもの）も DEFAULTS.alert_timeout_ms で止める。Resend が応答しないまま
// Cloudflare が waitUntil を打ち切ると finally も走らず、送っていない印が残ってその日の通知を止めてしまうため
async function sendAlert(env, log, key, subject, lines, redact = false, signal = null) {
  if (!signal) {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), DEFAULTS.alert_timeout_ms);
    try { return await sendAlert(env, log, key, subject, lines, redact, ac.signal); } finally { clearTimeout(timer); }
  }
  if (!env.DB || !env.RESEND_API_KEY || !env.ALERT_TO || !env.ALERT_FROM) { log('alert', 'mail skipped (secret missing)', key); return; }
  if (signal?.aborted) return;
  const day = utcDay();
  if (await countUp(env.DB, key, day, 1) == null) return; // 今日はもう送った
  let sent = false, res;
  try {
    if (signal?.aborted) return; // finally で印を消す
    res = await fetch('https://api.resend.com/emails', {
      ...(signal ? { signal } : {}),
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.ALERT_FROM,
        to: env.ALERT_TO.split(',').map(s => s.trim()).filter(Boolean), // カンマ区切りで複数可
        subject,
        text: lines.join('\n'),
      }),
    });
    sent = res.ok;
  } catch (err) {
    log('alert', 'mail failed', key, ...(redact ? [] : [err && err.message]));
  } finally {
    // HTTP エラーだけでなく、fetch 自体が通信例外で終わったときも次回に再試行できるよう戻す。
    if (!sent) await env.DB.prepare(`DELETE FROM rate_limit WHERE ip = ?1 AND day = ?2`).bind(key, day).run();
  }
  // 成功の本文は使わないので取り消す（本文が止まっても通信を残さない。送った印はそのまま）
  if (res && sent) await res.body?.cancel().catch(() => {});
  // エラー本文の受信が止まっても再試行を妨げないよう、印を解除してから本文を読む。
  if (res && !sent) {
    if (redact) { log('alert', 'mail failed', res.status); await res.body?.cancel().catch(() => {}); }
    else log('alert', 'mail failed', key, res.status, (await res.text().catch(() => '')).slice(0, 200));
  }
}

// 検索は本文を判定にだけ使い、例外・本文をログにも通知にも渡さない。
// signal を渡すと（②の通知）、その signal で止まる通知を待って返す。渡さなければ（③とチャット）いままでどおり
// ctx.waitUntil に任せて待たない。{ billingFailure: true } は、呼び出し元が課金障害と確かめ済みの印で、
// 本文を読まずに状態だけで通知する（②は Jev の期限の中で本文を読み、確かめてから呼ぶ）。
function searchUpstream(env, ctx, log, purpose, signal = null) {
  return Object.assign(Object.create(env), {
    onUpstreamError: async (provider, res, { billingFailure = false } = {}) => {
      if (!billingFailure && await billingFailureBody(res, provider, SITE_RANK.error_body_max_bytes, null) === null) return;
      log('site_search', 'upstream_alert', provider, res.status);
      const task = sendAlert(env, log, `alert:${provider}:${res.status}`, `[MAGI] ${PROVIDER_NAMES[provider] || provider} の呼び出しが HTTP ${res.status} で失敗しています`, [
        `用途: ${purpose}`, `会社: ${PROVIDER_NAMES[provider] || provider}`, upstreamFailureText(res.status),
      ], true, signal).catch(() => log('site_search', 'alert_failed'));
      if (signal) return task;
      ctx.waitUntil(task);
    },
  });
}

// ②の通知：要求の切断とは別の期限（SITE_RANK.alert_timeout_ms）で必ず終える。通知全体を1つの Promise として
// ctx.waitUntil に渡す（期限が来たら signal で中止し、sendAlert の後始末が終わるまで待つ）。通知の成否は②の結果に響かない
function alertWithDeadline(ctx, log, ms, task) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  ctx.waitUntil(Promise.resolve().then(() => task(ac.signal)).catch(() => log('site_rank', 'alert_failed')).finally(() => clearTimeout(timer)));
}

// 404の会話の検索語と回答から、続きの履歴の検査（cleanSiteHistory）で拒む文字を除く。
// 画面は送った検索語と受け取った回答をそのまま履歴にして送り返すので、ここで除かないと続きが毎回400になる。
// 検索語は1行なので改行・タブも除き、回答は改行・タブを残す。
const queryControls = new RegExp(TEXT_CONTROL_RE.source, 'g'), replyControls = new RegExp(LINE_CONTROL_RE.source, 'g');

// A5の履歴は3往復だけ。ページ名は入力の検査に使い、事実の根拠にはしない。
function cleanSiteHistory(value) {
  if (value === undefined) return [];
  const cfg = SITE_SEARCH.conversation;
  if (!Array.isArray(value) || value.length > cfg.history_limit || value.length % 2) return null;
  const text = (s, max) => typeof s === 'string' && !!s.trim() && Array.from(s).length <= max && !LINE_CONTROL_RE.test(s);
  const rows = [];
  for (const [i, row] of value.entries()) {
    const assistant = i % 2 === 1;
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(k => !['role','content','pages'].includes(k))
      || row.role !== (assistant ? 'assistant' : 'user') || !text(row.content, assistant ? cfg.assistant_chars : cfg.user_chars)
      || !assistant && row.pages !== undefined) return null;
    const pages = assistant && row.pages !== undefined ? row.pages : [];
    if (!Array.isArray(pages) || pages.length > 3 || pages.some(p => !exactKeys(p, ['title', 'url'])
      || !text(p.title, cfg.title_chars) || !text(p.url, cfg.url_chars) || !/^\/(?!\/)/.test(p.url)
      || /[\\\s?#]/.test(p.url) || new URL(p.url, 'https://tk.st').origin !== 'https://tk.st')) return null;
    rows.push({role:row.role, content:row.content, ...(assistant ? {pages:pages.map(p => ({title:p.title,url:p.url}))} : {})});
  }
  return rows;
}

// 検索の入口（③・②）の断り方。404 の画面は status と code だけを読む
const searchFail = ({ requestId, cors }) => (status, code) => httpError(status, {
  stage: status === 429 ? 'rate_limit' : status < 500 ? 'bad_request' : 'upstream', code,
  message: status === 429 ? '本日の利用上限に達しました。明日またお試しください' : status < 500 ? '検索の入力が不正です' : 'いまは AI に聞けません',
  retryable: status === 503,
}, requestId, cors);

// 検索の入口の本文を読む（JSON だけ）。受け付けは②・③とも SITE_RANK.request_timeout_ms まで（遅い本文で待ち続けない）。
// ②の残りの時間は、受付からの経過を引いて数える。読めなければ { response } で断る応答を返す
async function readSearchBody(request, maxBytes, signal, fail, metrics = {}) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return { response: fail(400, 'invalid_json') };
  try { return { body: await searchDeadline(SITE_RANK.request_timeout_ms, s => readJsonLimited(request, maxBytes, s, metrics), signal) }; }
  catch (err) { return { response: fail(err.envelope?.http_status || 400, err.envelope?.code || (err.searchCode === 'timeout' ? 'request_timeout' : 'invalid_json')) }; }
}

// POST /search/api/rank：5scopeの②の共通入口。本文を読んだら handleSiteRank へ直接渡す（③の会話の期限と分岐を通さない）。
// 期限は handleSiteRank が受付からの経過で数える。記録は handleSiteRank の site_rank の1行だけ
async function handleSearchRank(request, env, ctx, context) {
  const fail = searchFail(context), started = Date.now();
  const read = await readSearchBody(request, SITE_SEARCH.request_bytes, request.signal, fail);
  if (read.response) return read.response;
  try { return await handleSiteRank(request, env, ctx, context, read.body, request.signal, started); }
  catch (_) { return fail(503, 'search_unavailable'); }
}

// 旧入口 POST /magi2/site-search。mode の付いた要求は②（handleSiteRank）、それ以外は③（404 の AI 検索と会話）
async function handleSiteSearch(request, env, ctx, { requestId, cors, log }) {
  const fail = searchFail({ requestId, cors });
  const started = Date.now();
  let rank = false; // ②の要求は site_rank の1行だけを残す（③の elapsed_ms に混ぜない）
  let costMeter = null, costDay = null;
  try {
    return await searchDeadline(SITE_SEARCH.request_timeout_ms, async signal => {
      const params = new URL(request.url).searchParams;
      const siteChat = params.get('site_chat') === '1', metrics = {};
      const read = await readSearchBody(request, siteChat ? SITE_SEARCH.conversation.request_bytes : SITE_SEARCH.request_bytes, signal, fail, metrics);
      if (read.response) return read.response;
      const body = read.body;
      // mode のある要求は②。'rank' 以外の mode を③として動かさない
      if (Object.hasOwn(body, 'mode')) {
        rank = true;
        if (metrics.bytes > SITE_SEARCH.request_bytes) return fail(413, 'request_too_large');
        return await handleSiteRank(request, env, ctx, { requestId, cors, log }, body, signal, started);
      }
      const allowed = siteChat ? ['query','locale','history','reply_language'] : ['query','locale'];
      if (Object.keys(body).some(k => !allowed.includes(k)) || typeof body.query !== 'string' || !['ja', 'en'].includes(body.locale)) return fail(400, 'invalid_query');
      const query = body.query.replace(queryControls, '').trim();
      if (!query || Array.from(body.query).length > SITE_SEARCH.query_max_chars) return fail(400, 'invalid_query');
      if ([...params.keys()].some(k => !['site_debate','site_chat'].includes(k) || params.getAll(k).length !== 1 || params.get(k) !== '1')) return fail(400, 'invalid_site_debate');
      if (!params.has('site_debate')) return httpError(409, { stage: 'bad_request', code: 'site_search_update_required',
        message: 'ページを再読み込みしてください', retryable: false }, requestId, cors);
      const history = siteChat ? cleanSiteHistory(body.history) : [];
      const replyLanguage = siteChat && body.reply_language !== undefined ? cleanReplyLanguage(body.reply_language) : null;
      if (!history || siteChat && (body.reply_language !== undefined && !replyLanguage || history.length && !replyLanguage)) return fail(400, 'invalid_history');
      const qa = await qaGuard(env, () => ({ kind: 'site', text: query, images: [], historyMessages: history.length }),
        { requestId, cors, log }, () => fail(503, 'search_unavailable'));
      if (qa.response) return qa.response;
      env = qa.env;
      if (env.SITE_SEARCH_ENABLED !== 'true' || !env.DB) return fail(503, 'search_unavailable');
      const [pages, cards] = await Promise.all([getSitePages(ctx, body.locale, signal), getPersonaCards(ctx, () => {})]);
      if (signal.aborted) throw searchFailure('cancelled');
      const day = utcDay();
      const ip = quotaKey(request);
      // 続きの質問は通常チャットの回数、初回は AI 検索の回数で数える
      const quota = history.length > 0
        ? { ipKey: ip, globalKey: 'global', ipLimit: DEFAULTS.daily_limit, globalLimit: DEFAULTS.global_daily_limit,
          alert: 'alert:global', subject: '[MAGI] 本日のサイト全体の上限に達しました' }
        : { ipKey: 'search:' + ip, globalKey: 'search:global', ipLimit: SITE_SEARCH.daily_limit, globalLimit: SITE_SEARCH.global_daily_limit,
          alert: 'alert:site-search-global', subject: '[MAGI] AI検索の本日の全体上限に達しました' };
      // 続きの質問は通常チャットと同じ行を、通常チャットと同じく一緒に数える（全体の上限で断る回は利用者の回数も進めない）。
      // 初回の AI 検索は従来どおり IP → 全体の順で、全体の上限で断った回も IP の回数を残す
      // 続きは通常チャットの MAGIトークンの行なので、続き1回の量（DEFAULTS.tokens.site_followup）を進める
      const costActive = history.length > 0 && env.MAGI_YEN_QUOTA === 'true';
      const counted = costActive
        ? { limited: (await readCostBalance(env.DB, ip, day, log, ctx)).limited }
        : history.length > 0
        ? await countUpPair(env.DB, quota.ipKey, quota.globalKey, day, quota.ipLimit, quota.globalLimit, DEFAULTS.tokens.site_followup)
        : await countUp(env.DB, quota.ipKey, day, quota.ipLimit) == null ? { limited: 'ip' }
          : await countUp(env.DB, quota.globalKey, day, quota.globalLimit) == null ? { limited: 'global' } : {};
      if (counted.limited === 'ip') return fail(429, 'daily_limit_exceeded');
      if (counted.limited === 'global') {
        // 円建ての続きは通常チャットと同じ全体の枠なので、通常チャットと同じ通知（上限の値も円建て）
        if (costActive) alertGlobalLimit(env, ctx, log, day, true, true);
        else ctx.waitUntil(sendAlert(env, log, quota.alert, quota.subject, [
          `UTC日付: ${day}`, `全体上限: ${quota.globalLimit}`,
        ], true).catch(() => log('site_search', 'alert_failed')));
        return fail(429, 'global_daily_limit_exceeded');
      }
      if (signal.aborted) throw searchFailure('cancelled');
      if (costActive) { costDay = day; costMeter = await startCostMeter(env.DB, ip, day, log, ctx); }
      const upstream = searchUpstream(env, ctx, log, '404検索');
      if (costMeter) upstream.usageMeter = costMeter;
      let langNote = languageNote({ code: body.locale }), language = replyLanguage;
      // 新旧③の応答形をここで揃える。旧③には会話の言語・終了状態を足さない。
      const reply = (result, comment, closed = false) => jsonResponse({
        request_id: requestId, ...result, comment: comment.replace(replyControls, ''),
        ...(siteChat ? { reply_language: language, closed } : {}),
      }, cors, 200, { 'Cache-Control': 'no-store' });
      if (siteChat) {
        const input = {profile:'site-search', texts:[...history.filter(m => m.role === 'user').map(m => m.content), query],
          seed:history[0]?.content || query, replyLanguage, uiLanguage:body.locale};
        const classified = await withTimeout(INTENT_CLASSIFY.timeout_ms, s => classifyQuery(upstream, input, s, log), signal)
          .catch(err => { if (signal.aborted) throw err; return classifyQuery({}, input, signal, log); });
        langNote = classified.langNote; language = classified.classification.reply_language;
        if (classified.malice) {
          const comment = await replyToMalice({env:upstream,cards,classified,uiLanguage:body.locale,signal,send:discardEvents,log});
          await costMeter?.finish();
          return reply({ status: 'no_results', results: [] }, comment, true);
        }
      }
      // 履歴のページ名は信頼せず、現行の索引で1回だけ照合して、ページ選びと回答の両方に使う
      const conversation = resolveSiteHistory(history, pages);
      const result = await selectSitePages({ query, locale: body.locale, pages, conversation, purpose: 'requested', signal, log,
        call: opts => callModel({ ...opts, env: upstream }) });
      const previousPages = conversation.flatMap(row => row.pages || []);
      const messages = [...(previousPages.length ? [{role:'system',content:SITE_SEARCH.history_answer_prompt + '\n' + JSON.stringify(previousPages)}] : []),
        ...history.map(row => ({role:row.role,content:row.content})), {role:'user',content:query}];
      const answer = await runFactAnswer({ upstream, cards, messages,
        langNote, pageChoice: result, siteOnly: true, signal, send: discardEvents, log: stage => log('site_search', stage) });
      await costMeter?.finish();
      return reply(result, answer);
    }, request.signal);
  } catch (error) {
    const costLimited = costLimitOf(error);
    // 途中で全体の予約に断られた回も、入口で断った回と同じく管理者へ知らせる（1日1通）
    if (costLimited === 'global') alertGlobalLimit(env, ctx, log, costDay, true, true);
    if (costLimited) return fail(429, costLimited === 'ip' ? 'daily_limit_exceeded' : 'global_daily_limit_exceeded');
    // ②がここに来るのは切断だけ（②の期限は内側で応答する）。②の記録は handleSiteRank の1行に任せる
    if (!rank) log('site_search', 'unavailable');
    return fail(503, 'search_unavailable');
  }
  finally {
    if (costMeter) ctx.waitUntil(costMeter.finish());
    if (!rank) log('site_search', 'elapsed_ms', Date.now() - started);
  }
}

// 404 のサイト内検索の②（Jev の検索。assets/archive/site-search-design.md 3章）。
// 応答はどれも { status, complete, reason, searched, results } の形。回数の上限は 429、要求の誤りは 400、ほかは 200。
// 検索語・候補の中身・上流の本文はログにも通知にも出さない
async function handleSiteRank(request, env, ctx, { requestId, cors, log }, body, signal, started) {
  const info = { total: null, candidates: null, judged: null, above: 0, indexMs: null, jevMs: null, indexHash: null, candidateHash: null };
  const scope = body.scope, daily = isDailyScope(scope);
  const contract=new URL(request.url).pathname==='/search/api/rank';
  let config, filters, generation;
  // 期限・切断で先に応答を返した後も、中の処理は signal の効かない待ち（D1 など）の間は進むので、ログは最初の1回だけ
  let logged = false;
  const reply = (httpStatus, r) => {
    if (!logged) log('site_rank', r.status, r.reason, info.total, info.candidates, info.judged, info.above, info.indexMs, info.jevMs, Date.now() - started,
      config?.revision ?? SITE_RANK.revision, info.indexHash, info.candidateHash, isSearchScope(scope) ? scope : 'invalid');
    logged = true;
    const newSearched=info.total===null?null:{scope,filters:filters || {},generation:info.generation,total:info.total,
      candidates:r.searched?.candidates ?? info.candidates ?? 0,judged:r.searched?.judged ?? info.judged ?? 0};
    return jsonResponse({ request_id: requestId, status: r.status, complete: r.complete, reason: r.reason, searched: contract?newSearched:r.searched, results: r.results,
      ...(daily || contract ? { cached: r.cached === true } : {}) },
      cors, httpStatus, { 'Cache-Control': 'no-store' });
  };
  const searched = () => info.total === null ? null : { total: info.total, candidates: info.candidates ?? 0, judged: info.judged ?? 0,
    ...(daily ? { generation: info.generation } : {}) };
  const fail = (reason, httpStatus = 200) => reply(httpStatus, { status: 'failed', complete: false, reason, searched: searched(), results: [] });
  const raw = body.query;
  const query = rankQuery(raw);
  if ((!contract && !['site','nitori','retail'].includes(scope)) || (contract && body.search_contract!==1)
    || Object.keys(body).some(k => !['query', 'locale', 'mode', 'scope', ...(contract?['search_contract','filters','generation']:daily ? ['filters', 'generation'] : [])].includes(k)) || body.mode !== 'rank'
    || !['ja', 'en'].includes(body.locale) || typeof raw !== 'string' || Array.from(raw).length > SITE_RANK.query_max_chars || !query
    || new URL(request.url).search) return fail('invalid_request', 400);
  try {
    config = rankScopeConfig(scope);
    if(contract && scope==='site' && body.filters!==undefined && (!body.filters || typeof body.filters!=='object'
      || Array.isArray(body.filters) || Object.keys(body.filters).length)) return fail('invalid_request',400);
    filters = normalizeScopeFilters(scope, contract && scope==='site'?undefined:body.filters); generation = scopeGeneration(scope, body.generation);
  } catch (_) { return fail('invalid_request', 400); }
  if (!rankScopeEnabled(env, scope)) return fail('disabled');
  // 本番測定中の媒体は専用キー付きの要求だけ許し、公開画面は停止したままにする。
  if ((daily || contract) && String(env.SITE_RANK_EVAL_SCOPES || '').split(',').map(s => s.trim()).includes(scope)
    && !sameSecret(request.headers.get('x-api-key'), env.SITE_RANK_EVAL_KEY)) return fail('disabled');
  if (!env.DB || !env[SITE_RANK.key]) return fail('unavailable');
  try {
    return await searchDeadline(Math.max(1, SITE_RANK.request_timeout_ms - (Date.now() - started)), async s => {
      // signal を受け取らない待ち（ハッシュ・D1）の後で止まっていたら、回数も Jev も使わずに抜ける
      const stopped = () => { if (s.aborted) throw searchFailure('cancelled'); };
      const indexStarted = Date.now();
      let snapshot;
      try {
        if(contract) {
          const checked=await getRankSnapshot(scope,{ctx,generation,signal:s});snapshot=checked.snapshot;
          if(snapshot) {info.total=filterRankItems(snapshot,scope,filters).length;info.generation=checked.generation;}
          if(checked.updating || !snapshot) return fail('index_updating');
          if(daily && ((filters.category && !snapshot.categories.has(filters.category)) || (filters.month && !snapshot.months.has(filters.month)))) return fail('invalid_request',400);
          if(!daily && scope!=='site' && Object.keys(filters).length && info.total===0) return fail('invalid_request',400);
        } else snapshot = daily ? await getDailySnapshot(scope, { filters, generation, signal: s, ctx }) : await getSiteSnapshot(ctx, s);
      }
      catch (e) {
        if (e.searchCode === 'cancelled') throw e;
        const code = e.searchCode;
        return fail(code === 'invalid_request' || code === 'index_updating' ? code : 'index_unavailable', code === 'invalid_request' ? 400 : 200);
      }
      info.indexMs = Date.now() - indexStarted;
      [info.indexHash, info.candidateHash] = await Promise.all([snapshotHash(snapshot), rankCandidateHash(snapshot)]);
      stopped();
      if (!daily && !snapshot.rankReady) return fail('index_unavailable');
      // 新契約は版の照合の時点で数えてある
      if (daily && !contract) { info.total = filterRankItems(snapshot, scope, filters).length; info.generation = snapshot.generation; }
      // 回数は IP → 全体の順に判定し、1つの文で一緒に進める。IP で断った要求は全体を、全体で断った要求は IP を進めない
      // （全体の上限の後に、利用者ごとの D1 の書き込みを残さない）。キャッシュから返すときも数える（キャッシュで上限を避けられない）
      const day = utcDay(), ip = quotaKey(request);
      const counted = await countUpPair(env.DB, 'rank:' + ip, 'rank:global', day, SITE_RANK.daily_limit, SITE_RANK.global_daily_limit);
      stopped();
      if (counted.limited === 'ip') return fail('rate_limited', 429);
      if (counted.limited) {
        alertWithDeadline(ctx, log, SITE_RANK.alert_timeout_ms, sig => sendAlert(env, log, 'alert:site-rank-global', '[MAGI] サイト内検索（Jev）の本日の全体上限に達しました', [
          `UTC日付: ${day}`, `全体上限: ${SITE_RANK.global_daily_limit}`,
        ], true, sig));
        return fail('rate_limited', 429);
      }
      stopped();
      if (!daily && !contract) info.total = filterRankItems(snapshot, scope, filters).length;
      // 課金障害と確かめた失敗だけ通知する。通知は要求の切断とは別の期限で終え、検索の結果と速さに響かせない
      const onBilling = status => alertWithDeadline(ctx, log, SITE_RANK.alert_timeout_ms,
        sig => searchUpstream(env, ctx, log, 'サイト内検索', sig).onUpstreamError('typesafe', { status }, { billingFailure: true }));
      const r = await rankSearch({ env, snapshot, query, locale: body.locale, signal: s, onBilling, progress: info, scope, filters: daily || contract ? filters : null });
      Object.assign(info, { candidates: r.searched?.candidates ?? null, judged: r.searched?.judged ?? null, above: r.above, jevMs: r.jevMs });
      return reply(200, r);
    }, signal);
  } catch (e) { return fail(e.searchCode === 'timeout' ? 'timeout' : 'unavailable'); }
}

// 共通検索の候補クリックを記録する（設定は personas.js の SEARCH_CLICK）。画面は sendBeacon で送り、応答を読まない。
// 押したページが今も公開されているかは集計（search-boost.py）で確かめる。ここでは形と画面の種類に合うかだけを見る。
// 対象と日刊の媒体のディレクトリは search-scope.js の SEARCH_SCOPES を正本にする。
const CLICK_LISTS = ['suggest', 'local', 'semantic'];
function clickHref(scope, value) {
  if (!isSearchScope(scope) || typeof value !== 'string' || Array.from(value).length > SEARCH_CLICK.href_max_chars) return null;
  if (isDailyScope(scope)) return new RegExp(`^/job/${searchScope(scope).media}/[1-9][0-9]{7}/#art-[1-9][0-9]*$`).test(value) ? value : null;
  const path = rankSiteUrl(value);
  if (path !== value || /%(?:2e|2f|5c)/i.test(value)) return null;
  return scope === 'site' || path.startsWith(`/${scope}/`) ? path : null;
}
async function handleSearchClick(request, env, { requestId, cors, log }) {
  const fail = (status, code) => httpError(status, { stage: status === 429 ? 'rate_limit' : 'bad_request', code, message: '記録できませんでした', retryable: false }, requestId, cors);
  if (env.SEARCH_CLICK_ENABLED !== 'true' || !env.DB) return new Response(null, { status: 204, headers: cors });
  // 塩が無いと IP のハッシュを総当たりで戻せるので、記録しない。
  if (!env.SEARCH_CLICK_SALT) { log('search_click', 'salt_missing'); return new Response(null, { status: 204, headers: cors }); }
  let body;
  try { body = await readJsonLimited(request, SEARCH_CLICK.request_bytes); } catch (err) { return fail(err.envelope?.http_status || 400, 'invalid_json'); }
  const { scope, query, list, position } = body || {};
  const href = clickHref(scope, body?.href);
  if (!exactKeys(body, ['href', 'list', 'position', 'query', 'scope'])
    || !href || !CLICK_LISTS.includes(list)
    || !Number.isSafeInteger(position) || position < 1 || position > SEARCH_CLICK.position_max
    || typeof query !== 'string' || query !== query.trim() || !query || Array.from(query).length > SEARCH_CLICK.query_max_chars
    || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(query)) return fail(400, 'invalid_click');
  const day = utcDay(), ip = requestIP(request);
  try {
    // 1つの文で両方を進める（全体の上限の後は、利用者の枠にも D1 の書き込みを使わない）
    if ((await countUpPair(env.DB, `click:${quotaKey(request)}`, 'click:global', day, SEARCH_CLICK.ip_daily_limit,
      SEARCH_CLICK.global_daily_limit)).limited) return fail(429, 'click_limit_exceeded');
    // 同じ人の重複は集計で除く。IP は secret を混ぜたハッシュの先頭だけを残す（日をまたいでも1人と数え、IP へは戻せない）。
    const visitor = (await sha256(`${env.SEARCH_CLICK_SALT}:${ip}`)).slice(0, 16);
    await env.DB.prepare(`INSERT INTO search_clicks (day, at, scope, query, href, list, position, visitor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(day, Date.now(), scope, query, href, list, position, visitor).run();
  } catch (_) { log('search_click', 'record_failed'); return fail(503, 'unavailable'); }
  return new Response(null, { status: 204, headers: cors });
}

// 1人格ぶんの呼び出し。空応答 / 5xx は1回だけ自動リトライ（リトライ後も不可なら throw）。
// temperature はテーマ依存の「揺らぎ」（未指定なら DEFAULTS.temperature）。
async function fetchPersonaText(env, p, messages, signal, log, round = 1, temperature) {
  const baseCfg = DEFAULTS.models.persona[p.codename];
  const cfg = p.direct ? { ...baseCfg, max_tokens: Math.max(baseCfg.max_tokens, DEFAULTS.direct_persona_max_tokens) } : baseCfg;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await callModel({
      env, cfg, stream: false, signal, temperature,
      messages: [{ role: 'system', content: p.system_prompt }, ...messages],
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      // 上流のエラー本文は入力を映しうるので、新契約のチャットではログへ渡さない
      log('persona_call', p.codename, cfg.provider, `r${round}`, `HTTP ${res.status}`, `attempt=${attempt}`, env.privateChat ? '[redacted]' : detail);
      if (res.status >= 500 && attempt < 2) continue; // 一時的なサーバ起因のみ再試行
      throw stageError('persona_call', `${cfg.provider}_http_${res.status}`, `${p.codename} への呼び出しが失敗しました (HTTP ${res.status})`, { persona: p.codename, round, detail, retryable: res.status >= 500 });
    }
    const choice = (await res.json()).choices?.[0] || {};
    const raw = stripOwnHeader(stripCharCount((choice.message?.content || '').trim()), p);
    const limit = p.direct ? Math.max(DEFAULTS.persona_response_max_chars, DEFAULTS.input.assistant_max_chars) : DEFAULTS.persona_response_max_chars;
    const text = classifySlice(raw, limit);
    const clipped = text.length < raw.length;
    log('persona_call', p.codename, cfg.provider, `r${round}`, `finish_reason=${choice.finish_reason}`, `len=${text.length}`, `attempt=${attempt}`);
    // 採用するのは最後まで書いた（stop）か上限で切れた（length）本文だけ。安全フィルター（content_filter）や
    // 上流の資源不足などで打ち切られた途中の本文は、票の印を含んでいても意見・票にしない（欠席にする）
    const complete = choice.finish_reason === 'stop' || choice.finish_reason === 'length';
    if (text && complete) return ((p.magi || p.direct) && choice.finish_reason === 'length' || p.direct && clipped) ? text + '…' : text;
    // 空応答・途中の打ち切りは1回だけ再試行。安全フィルターで止められたなら同じ結果になるので試さない
    if (attempt < 2 && choice.finish_reason !== 'content_filter') continue;
    throw stageError('persona_call', text ? 'incomplete_persona_output' : 'empty_persona_output', `${p.codename} が${text ? '途中で打ち切られた' : '空の'}応答を返しました (finish_reason=${choice.finish_reason})`, { persona: p.codename, round, retryable: true });
  }
  // ループは attempt=2 で必ず return/throw に到達するためここには来ない（防御的）
  throw stageError('persona_call', 'unreachable', `${p.codename} の応答取得に失敗しました`, { persona: p.codename, round, retryable: true });
}

// 題と次の質問の予測の補助モデル呼び出し（非クリティカル：失敗しても null）。
// request() が呼び出しの中身（cfg・messages・temperature）を、shape(raw) が整形した本文を返す。
// 文の組み立ても try の中で行い、どこで失敗しても `${purpose}_call` のログを残して null にする
async function fetchAuxLine(env, purpose, request, shape, signal, log) {
  try {
    const res = await callAuxModel({ env, stream: false, signal, ...request() }, log, purpose);
    if (!res.ok) { res.body?.cancel().catch(() => {}); log(`${purpose}_call`, `HTTP ${res.status}`); return null; }
    const text = shape(((await res.json()).choices?.[0]?.message?.content || '').trim());
    log(`${purpose}_call`, `len=${text.length}`);
    return text || null;
  } catch (e) {
    log(`${purpose}_call`, 'failed', e && e.name);
    return null;
  }
}

// 会話の初回ユーザー発言からチャットタイトルを要約生成（非クリティカル：失敗しても null）。
function fetchTitle(env, lastContent, langNote, signal, log, attachments = null) {
  return fetchAuxLine(env, 'title', () => {
    // lastContent は文字列か画像込みのパート配列。画像だけの発言でも題を付けられる。
    // 添付（attachments は名前の配列）は本文を渡さず名前だけを足す（題には足りる）。
    // 発言は見出しを付けて引用する（そのまま渡すと、モデルが題ではなく答えを書く）
    // 画像は本物を渡すので、注記は添付の名前だけ
    const quoted = `${TITLER.input_header}
${[contentText(lastContent).trim(), ...mediaNotes('', attachments, true)].filter(Boolean).join('\n') || '（文字なし。画像だけ）'}`;
    return {
      cfg: DEFAULTS.models.titler,
      messages: [{ role: 'system', content: withLangNote(TITLER.system_prompt, langNote) }, { role: 'user', content: withImages(quoted, contentImages(lastContent)) }],
    };
  },
  // タイトルは1行・記号類を除去し、保険として長さを制限（英語の4語が収まる長さ）
  raw => classifySlice(raw.replace(/[\r\n"'`「」『』]/g, '').trim(), 40), signal, log);
}

const withLangNote = (prompt, langNote) => langNote ? `${prompt}\n\n${langNote}` : prompt;

// ---- 会話をまたぐ記憶（MEMORY・MEMORIZER） ----
// 比べるときは大文字小文字・空白・文の区切りの句読点と括弧・引用符の違いを無視する（同じことを言い換えずに二度覚えない）。
// それ以外の記号は意味を持つので残す（C と C++ と C#、3.5 と 35 を別のことにする）。数字の間の点も残す。画面の agentMemoryKey と同じ
const memoryKey = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  .replace(/[。、,!?…・「」『』()\[\]【】"'“”‘’]/g, '').replace(/\.(?!\d)/g, '');
// モデルの出力（JSON の文字列配列）を確かめ、覚える候補だけを返す。形が違えば null（何も送らない）
function cleanMemoryNotes(raw, existing = []) {
  const start = raw.indexOf('['), end = raw.lastIndexOf(']');
  if (start < 0 || end < start) return null;
  let list;
  try { list = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const seen = new Set(existing.map(memoryKey)), out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const text = item.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
    const key = memoryKey(text);
    if (!text || !key || Array.from(text).length > MEMORY.item_max_chars || seen.has(key)) continue;
    seen.add(key); out.push(text);
    if (out.length >= MEMORY.add_max) break;
  }
  return out;
}
// 記憶がオンの通常チャットで、最新の発言から覚えることを抜き出す（非クリティカル：失敗・時間切れでも null で会話は続ける）。
// 発言・文脈・既存の記憶は見出しを付けて1つの user 発言にまとめる（チャットの形のまま渡すと、モデルが答えを書く）
async function fetchMemoryNotes(env, { text, context, existing }, langNote, signal, log) {
  const messages = [{ role: 'system', content: withLangNote(MEMORIZER.system_prompt, langNote) }, { role: 'user', content: [
    MEMORIZER.existing_header, JSON.stringify(existing),
    ...(context.trim() ? ['', MEMORIZER.context_header, tail(context.trim(), MEMORIZER.context_max_chars)] : []),
    '', MEMORIZER.input_header, classifySlice(text.trim(), MEMORIZER.input_max_chars),
  ].join('\n') }];
  try {
    const res = await callAuxModel({ env, stream: false, signal, cfg: DEFAULTS.models.memorizer, messages }, log, 'memory');
    if (!res.ok) { res.body?.cancel().catch(() => {}); log('memory_call', `HTTP ${res.status}`); return null; }
    const notes = cleanMemoryNotes(((await res.json()).choices?.[0]?.message?.content || '').trim(), existing);
    log('memory_call', notes ? `count=${notes.length}` : 'invalid');
    return notes;
  } catch (e) {
    log('memory_call', 'failed', e && e.name);
    return null;
  }
}

// 次の質問の予測（非クリティカル：失敗・時間切れでも null）。
// 会話は1本の文字起こしにして渡す（チャットの形のまま渡すと、モデルが AI の続きとして答えてしまう）。
// 画面が付けた状況説明（context）は、ユーザーの発言とは別の見出しで渡す。
// 出力の言語（langNote）は会話の後ろに付ける。
// 発言は末尾を残し（長い答えは最後の問いかけが大事）、状況説明は頭を残す（役割と場面が先に書いてある）
// 切り口で絵文字などのサロゲート対を割らない（classifySlice・classifyTail）
const tail = (t, max) => t.length > max ? '…' + classifyTail(t, max) : t;
const head = (t, max) => t.length > max ? classifySlice(t, max) + '…' : t;

function fetchSuggestion(env, convo, context, langNote, signal, log) {
  return fetchAuxLine(env, 'suggest', () => {
    const transcript = convo.slice(-SUGGESTER.history_messages).map((m) => {
      const text = [tail(contentText(m.content).trim(), SUGGESTER.message_max_chars), ...mediaNotes(m.content, m.attachments)].join(' ');
      return `${m.role === 'user' ? 'ユーザー' : 'AI'}: ${text}`;
    }).join('\n');
    const input = [
      ...(context ? [SUGGESTER.context_header, head(context.trim(), SUGGESTER.context_max_chars), ''] : []),
      '【会話】', transcript, ...(langNote ? ['', langNote] : []),
    ].join('\n');
    return {
      cfg: DEFAULTS.models.suggester, temperature: SUGGESTER.temperature,
      messages: [{ role: 'system', content: SUGGESTER.system_prompt }, { role: 'user', content: input }],
    };
  }, (raw) => {
    // 1行目だけを使い、話者の名乗りと、文全体を囲む引用符を落とす。
    // 囲みは対で1組だけ外す（「曲名」——説明 の頭の「 だけを剥がすと、閉じの 」 が残って崩れる）
    let line = (raw.split(/\r?\n/).find(l => l.trim()) || '')
      .replace(/^\s*(?:ユーザー|user)\s*[:：]\s*/i, '').trim();
    const close = { '「': '」', '『': '』', '"': '"', '“': '”', "'": "'" }[line[0]];
    if (close && line.length > 1 && line.endsWith(close) && !line.slice(1, -1).includes(close)) line = line.slice(1, -1).trim();
    return classifySlice(line, SUGGESTER.max_chars);
  }, signal, log);
}

// 発言の画像・添付を、本文の代わりに書く注記（[画像2枚]・[添付1件]）。names なら添付を名前で書く（会話の保存）
function mediaNotes(content, attachments, names = false) {
  const imgs = contentImages(content).length, files = attachments?.length || 0;
  return [...(imgs ? [`[画像${imgs}枚]`] : []), ...(files ? [names ? `[添付: ${attachments.join(', ')}]` : `[添付${files}件]`] : [])];
}

// 保存する文から、制御文字（改行・タブは残す）と < > を落とす（AGENTS.md の XSS 対策。表示側も textContent で描く）
const storedText = text => String(text).replace(replyControls, '').replace(/[<>]/g, '');
// 会話の1往復を D1 に保存する（非クリティカル：DB が無い・失敗しても会話は続ける。本文はログに書かない）。
// プロンプトは文字だけ（画像は枚数、添付は名前）。期限切れの削除は保存受付と独立した scheduled で行う
async function storeConversationTurn(env, row, log) {
  if (!env.DB || env.CONVERSATION_STORE_ENABLED === 'false') return;
  const { content, attachments } = row.message;
  const request = classifySlice(storedText([contentText(content).trim(), ...mediaNotes(content, attachments, true)]
    .filter(Boolean).join('\n')), CONVERSATION_STORE.request_max_chars);
  const response = classifySlice(storedText(String(row.answer || '')), CONVERSATION_STORE.response_max_chars);
  if (!request || !response.trim()) return;
  try {
    await env.DB.prepare(`INSERT INTO conversations (created_at, ip, conversation_id, theme, intent, mode, request, response)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`).bind(new Date().toISOString(), row.ip, row.conversationId, row.theme, row.intent, row.mode, request, response).run();
    log('conversation_store', 'ok');
  } catch (err) {
    log('conversation_store', 'db_error', err.message);
  }
}

// 毎日、次の定期処理までに期限を迎える行も先に消す（最長365日。新規保存を止めた後も削除を続ける）。
async function cleanupConversationTurns(env, now) {
  if (!env.DB) return;
  const cutoff = new Date(now - (CONVERSATION_STORE.retention_days - 1) * 864e5).toISOString();
  await env.DB.prepare('DELETE FROM conversations WHERE created_at <= ?1').bind(cutoff).run();
}
// リアクション（評価）の行も、会話と同じく期限を迎えたものを毎日消す（IP と発言を期限なしに残さない）
async function cleanupReactions(env, now) {
  if (!env.DB) return;
  const cutoff = new Date(now - (DEFAULTS.reactions.retention_days - 1) * 864e5).toISOString();
  await env.DB.prepare('DELETE FROM reactions WHERE created_at <= ?1').bind(cutoff).run();
}
// rate_limit の古い行を消す（生の IP を日ごとに残し続けない）。day は 'YYYY-MM-DD' か分単位の 'YYYY-MM-DDTHH:MM' で、
// 日付の文字列で比べれば両方に効く。本番確認の予算ガード（qa:）は残す（DEFAULTS.rate_limit_retention_days）
async function cleanupRateLimits(env, now) {
  if (!env.DB) return;
  const cutoff = new Date(now - DEFAULTS.rate_limit_retention_days * 864e5).toISOString().slice(0, 10);
  await env.DB.prepare("DELETE FROM rate_limit WHERE day < ?1 AND ip NOT LIKE 'qa:%'").bind(cutoff).run();
}

// Webの回答のときだけ、プロンプトに付ける絵文字を別の呼び出しで選ぶ（非クリティカル：失敗・時間切れ・一覧に無い出力なら null）。
// それ以外の回答では統合の呼び出しが答えと一緒に選ぶ（reactionSplitter）。
// 今回の発言だけを見出しで引用して渡す（チャットの形のまま渡すと、モデルが答えを書く）。画像・添付は件数だけ
function fetchPromptReaction(env, lastContent, attachments, signal, log, open = false) {
  return fetchAuxLine(env, 'reaction', () => {
    const quoted = [PROMPT_REACTION.input_header, head(contentText(lastContent).trim(), PROMPT_REACTION.message_max_chars) || '（文字なし）',
      ...mediaNotes(lastContent, attachments)].join('\n');
    return {
      cfg: DEFAULTS.models.reactor,
      messages: [{ role: 'system', content: reactionText(open, 'system_prompt') }, { role: 'user', content: quoted }],
    };
  }, raw => pickReaction(raw, true, open) || '', signal, log);
}

// --- 討議の判定（personas.js の DEBATE）---
// 討議の記録。人格ごとに、これまでの回の意見を順に並べる（判定と統合で同じものを使う）。
// views は [{ round, text, ask }]。ask は統合人格がその人格に向けた問い（第3回以降）
const voteLabel = vote => vote === 'approve' ? '承認' : vote === 'reject' ? '否決' : '票なし';
const viewBody = v => v.absent ? PERSONA_ABSENT : v.text || '（理由なし）';
const viewLabel = (v) => v.round === 1 ? '初回' : v.round === 2 ? '討議後' : `第${v.round}回`;
const debateRecord = (opinions) => opinions.map(o => `- ${o.name}（${o.codename}）\n`
  + o.views.map(v => `  ${viewLabel(v)}${v.vote_state ? ` [${voteLabel(v.vote)}]` : ''}${v.ask ? `（自分の問い「${v.ask}」への答え）` : ''}: ${viewBody(v)}`).join('\n')).join('\n');

// 判定に渡す材料：画面の状況説明・今回より前の会話（直近）・今回の発言・討議の記録。
// 画像は渡さない（討議の文字だけで判定する。画像は聞かれた人格が見直す）
function judgeInput(plainMessages, context, opinions, langNote) {
  const earlier = plainMessages.slice(0, -1).slice(-DEBATE.transcript_messages)
    .map(m => `${m.role === 'user' ? 'ユーザー' : '自分'}: ${tail(contentText(m.content).trim(), DEBATE.message_max_chars)}`);
  const last = plainMessages[plainMessages.length - 1].content;
  return [
    ...(context ? ['【画面が付けた状況説明（ユーザーの発言ではない）】', head(context.trim(), DEBATE.context_max_chars), ''] : []),
    ...(earlier.length ? ['【ここまでの会話】', ...earlier, ''] : []),
    '【今回のユーザーの発言】', [contentText(last).trim(), ...mediaNotes(last)].join(' '), '',
    '【討議の記録】', debateRecord(opinions),
    ...(langNote ? ['', langNote] : []),
  ].join('\n');
}

const questionText = (text, max) => typeof text === 'string' && !!text.trim() && text.length <= max && !TEXT_CONTROL_RE.test(text);

function cleanUserQuestions(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) return null;
  const seen = new Set();
  const result = [];
  for (const q of value) {
    if (!exactKeys(q, ['question', 'options']) || !questionText(q.question, DEBATE.user_question_max_chars)
      || seen.has(q.question.trim()) || !Array.isArray(q.options) || q.options.length !== 3
      || q.options.some(o => !questionText(o, DEBATE.user_option_max_chars))
      || new Set(q.options.map(o => o.trim())).size !== 3) return null;
    seen.add(q.question.trim());
    result.push({ question: q.question.trim(), options: q.options.map(o => o.trim()) });
  }
  return result;
}

function cleanClarification(value) {
  if (!exactKeys(value, ['questions', 'intent', 'fresh']) || !['consult', 'music', 'site', 'research'].includes(value.intent)
    || !['yes', 'no'].includes(value.fresh)) return null;
  const questions = cleanUserQuestions(value.questions);
  return questions ? { questions, intent: value.intent, fresh: value.fresh } : null;
}

// JSON.parseが上書きしてしまう重複キー（エスケープ表記も含む）を、解析成功後に検出する。
function uniqueJSONKeys(text) {
  const tokens = text.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/g) || [], stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '{' || t === '[') stack.push(t === '{' ? new Set() : null);
    else if (t === '}' || t === ']') stack.pop();
    else if (t[0] === '"' && tokens[i + 1] === ':') {
      const key = JSON.parse(t), seen = stack.at(-1);
      if (seen?.has(key)) return false;
      seen?.add(key);
    }
  }
  return true;
}

function parseJudgement(text, active, allowUser) {
  const v = JSON.parse(text);
  if (!uniqueJSONKeys(text) || !exactKeys(v, ['next_step', 'assessment', 'persona_questions', 'questions'])
    || !['answer', 'ask_personas', 'ask_user'].includes(v.next_step)
    || typeof v.assessment !== 'string' || v.assessment.length > DEBATE.assessment_max_chars
    || !Array.isArray(v.persona_questions) || !Array.isArray(v.questions)) throw new Error('invalid_judgement');
  if (v.next_step === 'answer' && (v.questions.length || v.persona_questions.length)) throw new Error('answer_with_questions');
  if (v.next_step === 'ask_user') {
    const questions = cleanUserQuestions(v.questions);
    if (!questions || v.persona_questions.length) throw new Error('invalid_user_questions');
    return allowUser ? { ...v, questions } : { ...v, next_step: 'answer', questions: [] };
  }
  if (v.next_step === 'ask_personas') {
    const seen = new Set(), texts = new Set(), known = PERSONAS.map(p => p.codename);
    if (v.questions.length || !v.persona_questions.length || v.persona_questions.length > 3) throw new Error('invalid_persona_questions');
    for (const q of v.persona_questions) {
      if (!exactKeys(q, ['target', 'question']) || !known.includes(q.target) || seen.has(q.target)
        || !questionText(q.question, DEBATE.ask_max_chars) || texts.has(q.question.trim())) throw new Error('invalid_persona_question');
      seen.add(q.target); texts.add(q.question.trim());
    }
    v.persona_questions = v.persona_questions.filter(q => active.includes(q.target)).map(q => ({ ...q, question: q.question.trim() }));
    if (!v.persona_questions.length) v.next_step = 'answer';
  }
  return v;
}

// 正本のスキーマは変えず、利用者への確認を許可しない入口だけnext_stepを絞る。
function judgementFormat(allowUser) {
  if (allowUser) return DEBATE.format;
  const format = JSON.parse(JSON.stringify(DEBATE.format));
  format.json_schema.schema.properties.next_step = { type: 'string', enum: ['answer', 'ask_personas'] };
  return format;
}

// 判定と質問を1コールで生成する。形式不正・HTTP失敗時だけ別会社へ1回切り替える。
// 呼び出し元の同じ20秒のsignalを使い、切替時に締切を延ばさない。
async function fetchJudgement(env, { system, input, active, allowUser = false }, signal, log) {
  const format = judgementFormat(allowUser);
  for (const cfg of [DEFAULTS.models.judge, DEFAULTS.models.judge_fallback]) {
    if (signal.aborted) return null;
    try {
      const res = await callModel({
        env, cfg, stream: false, signal, response_format: format,
        messages: [{ role: 'system', content: system }, { role: 'user', content: input }],
      });
      if (!res.ok) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
      const choice = (await res.json()).choices?.[0] || {};
      if (choice.finish_reason !== 'stop') throw new Error(`finish_reason=${choice.finish_reason}`);
      return parseJudgement(choice.message?.content || '', active, allowUser);
    } catch (e) {
      log('debate', 'judge', cfg.provider, 'failed', e && (e.name || e.message));
    }
  }
  return null;
}

// --- 人格カード：サイト本文から自動生成した JSON を取り、人格の system プロンプトに足す ---
// isolate 内に保持する。起動直後はデプロイ時に同梱したカードで答えつつ、裏で最新を取りに行く。
// 取得できないときは直近のカード（同梱分を含む）のまま動くので、カード無し＝固定プロンプトだけで
// 答えることは、同梱分まで空のときを除いて起きない。カードが無くても会話は止めない。
//   expiresAt: 次に取り直す時刻。4枚そろえば ttl_ms 後、欠けや失敗なら retry_ms 後（起動時は 0 ＝すぐ取り直す）
//   refreshing: 裏での取り直しが進行中か（同時に来たリクエストが重ねて取りに行かないため）。
//     取得中の Promise は複数のリクエストで共有しない。先に来たリクエストが待たずに終わる（429 で返す等）と
//     取得が打ち切られ、共有して待つ側が止まりうるため。手元に同梱のカードがあるので、待つ必要もない。

// JSON（data/magi-context.json の形）から、人格ごとのカードを取り出す。1枚も無ければ null
function cardsFrom(data) {
  const cards = {};
  for (const [codename, v] of Object.entries((data && data.personas) || {})) {
    if (v && typeof v.card === 'string' && v.card.trim()) cards[codename] = classifySlice(v.card.trim(), PERSONA_CONTEXT.max_chars);
  }
  return Object.keys(cards).length ? cards : null;
}

const personaCards = { cards: cardsFrom(bundledContext), expiresAt: 0, refreshing: false };

async function refreshPersonaCards(log) {
  let cards = null;
  try {
    cards = await withTimeout(PERSONA_CONTEXT.fetch_timeout_ms, async (signal) => {
      const res = await fetch(PERSONA_CONTEXT.url, { signal });
      if (!res.ok) { res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
      // JSON として読めるかと、カードの有無で判定する
      const fetched = cardsFrom(await res.json());
      if (!fetched) throw new Error('no cards in JSON');
      return fetched;
    });
    log('persona_context', `cards=${Object.keys(cards).length}`);
  } catch (e) {
    cards = null;
    log('persona_context', 'failed', e && e.message);
  }
  // 人格ごとに上書きする。失敗・空の JSON・一部の人格が欠けた JSON でも、欠けた人格は
  // 直近のカードを保つ（まるごと置き換えると、欠けた人格だけ固定プロンプトに戻ってしまう）
  // そろうべきカードは3人格と統合人格の4枚
  const missing = cards ? [...PERSONAS.map(p => p.codename), SYNTHESIZER.codename].filter(c => !cards[c]) : [];
  if (missing.length) log('persona_context', 'missing', ...missing);
  const complete = !!cards && !missing.length;
  personaCards.expiresAt = Date.now() + (complete ? PERSONA_CONTEXT.ttl_ms : PERSONA_CONTEXT.retry_ms);
  if (cards) personaCards.cards = { ...personaCards.cards, ...cards };
  return personaCards.cards;
}

// 会話1回ぶんのカードを返す。期限切れでも手元にカードがあれば、それを返して裏で取り直す
// （会話を取得待ちにしない）。手元に何も無いとき（同梱分まで空のとき）だけ取得を待つ。
function getPersonaCards(ctx, log) {
  if (Date.now() < personaCards.expiresAt) return Promise.resolve(personaCards.cards);
  if (!personaCards.cards) return refreshPersonaCards(log);
  if (!personaCards.refreshing) {
    personaCards.refreshing = true;
    ctx.waitUntil(refreshPersonaCards(log).finally(() => { personaCards.refreshing = false; }));
  }
  return Promise.resolve(personaCards.cards);
}

const withCard = (p, cards, header = PERSONA_CONTEXT.header) => (cards && cards[p.codename])
  ? { ...p, system_prompt: `${p.system_prompt}\n\n${header}\n${cards[p.codename]}` }
  : p;

// 統合の本文と正常な終端の両方を確認する。EOF だけでは成功にしない。
// splitter があれば、本文の先頭の絵文字の印を切り取ってから流す（返す答えにも印を含めない）
async function readSynthesis(body, send, provider, signal, splitter = null) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '', answer = '', finished = false, finishReason = null;
  const emit = text => { if (text) { answer += text; send('integrated', { delta: text }); } };
  const line = (raw) => {
    if (!raw.startsWith('data:')) return;
    const { done, finish, delta } = streamEvent(provider, raw.slice(5).trim());
    if (finish) finishReason = finish;
    if (done) finished = true;
    if (typeof delta === 'string' && delta) emit(splitter ? splitter.feed(delta) : delta);
  };
  const stop = () => { reader.cancel().catch(() => {}); };
  if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
  try {
    while (!finished) {
      const { done, value } = await reader.read();
      // 終わりでは、デコーダーに残った途中の文字も書き出してから最後の行を読む
      if (done) { buf += dec.decode(); if (buf.trim()) line(buf.trim()); break; }
      buf += dec.decode(value, { stream: true });
      let nl;
      while (!finished && (nl = buf.indexOf('\n')) >= 0) {
        line(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
      }
    }
    if (signal?.aborted) throw stageError('synthesizer_call', 'cancelled', '統合応答が中断されました', { retryable: true });
    if (!finished || finishReason !== 'stop') throw stageError('synthesizer_call', 'incomplete_output', '統合応答が最後まで生成されませんでした', { retryable: true });
    if (splitter) emit(splitter.end());
    if (!answer.trim()) throw stageError('synthesizer_call', 'empty_output', '統合人格が空の応答を返しました', { retryable: true });
    return answer;
  } finally { signal?.removeEventListener('abort', stop); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// 統合の答えに書かせた判断の分かれ目の印（SYNTHESIZER.split_marker、例: [SPLIT:費用を抑えるなら内製]）を本文から切り取る。
// 行頭だけを見る。改行の後は、次の行が印でないと分かるまで（印の頭と食い違う文字が来るまで）空白・改行ごと手元に留める。
// 印の行は改行か本文の終わりまで集めて onPoint へ渡し（[SPLIT:-] は渡さない）、印の後に本文が続けば素通しに戻る。
// 長すぎる行（split_max_chars を超える）は、改行が同じ差分に入っていても印ではないとして素通しする。最初の印だけを使う。
// コードの囲み（``` か ~~~ の行で開閉）の中の印の行は、後ろに本文が続けば例として素通しする（例として書いた [SPLIT:…] を本文から消さない）。
// 囲みが閉じないまま答えが終わったときは、最後の印の行を分かれ目として切り取る（閉じ忘れても印を本文に出さない）。
// 開く行は ``` の後ろ（言語名など）に ` を含まないものだけ（```pip install foo``` のような1行のコードは囲みではない。CommonMark と同じ）
function decisionPointSplitter(onPoint) {
  const { split_marker: marker, split_max_chars: max } = SYNTHESIZER;
  // line（行頭で判定中）→ text（素通し）／ mark（印の行を集める）／ fmark（囲みの中の印の行。後ろに本文が続くか答えが終わるかまで留める）。
  // held は印の前の空白・改行（印なら捨て、印でなければ戻す）
  // fence は開いているコードの囲みの記号（``` など。閉じていれば ''）
  let buf = '', held = '', state = 'line', found = false, fence = '';
  const finish = raw => {
    const close = raw.lastIndexOf(']');
    const value = (close >= 0 ? raw.slice(0, close) : raw).replace(replyControls, ' ').trim();
    if (!found && value && value !== '-') { found = true; onPoint(value); }
  };
  const run = final => {
    let out = '';
    for (;;) {
      if (state === 'text') {
        const nl = buf.indexOf('\n');
        if (nl < 0) { out += buf; buf = ''; return out; }
        out += buf.slice(0, nl); buf = buf.slice(nl); state = 'line';
      }
      if (state === 'mark') {
        const nl = buf.indexOf('\n');
        if (nl < 0 && !final && buf.length <= marker.length + max) return out;
        if ((nl < 0 ? buf.length : nl) > marker.length + max) { out += held; held = ''; state = 'text'; continue; }
        finish(buf.slice(marker.length, nl < 0 ? undefined : nl));
        buf = nl < 0 ? '' : buf.slice(nl); held = ''; state = 'line';
        if (!buf) return out;
      }
      if (state === 'fmark') {
        const nl = buf.indexOf('\n');
        if ((nl < 0 ? buf.length : nl) > marker.length + max) { out += held; held = ''; state = 'text'; continue; }
        // 印の行の後ろに空白・改行しか無いうちは、答えの最後の行（閉じ忘れた囲みの後の印）かもしれないので留める
        if (!(nl < 0 ? '' : buf.slice(nl)).trim()) {
          if (!final) return out;
          finish(buf.slice(marker.length, nl < 0 ? undefined : nl));
          buf = ''; held = ''; state = 'line'; return out;
        }
        // 後ろに本文が続く＝囲みの中の例。そのまま流す
        out += held + buf.slice(0, nl); held = ''; buf = buf.slice(nl); state = 'line'; continue;
      }
      const t = buf.replace(/^\s+/, '');
      // 終わりに残った空白・改行だけの行は捨てる（印の前後の改行を答えに残さない）
      if (!t) { if (final) buf = ''; return out; }
      const lead = buf.slice(0, buf.length - t.length);
      // CommonMark のコード囲みは行頭スペース 0〜3 個まで（4スペース以上・タブのインデント行を囲みの開閉と誤認しない）
      const canFence = /^ {0,3}$/.test(lead.slice(lead.lastIndexOf('\n') + 1));
      // 囲みの記号が差分の切れ目で途切れていれば、記号の並びが終わるまで待つ（~~~ と ~ に分かれた ~~~~ を3文字と読まない）
      if (canFence && !final && /^(?:`+|~+)$/.test(t)) return out;
      const open = canFence ? t.match(/^(?:`{3,}|~{3,})/) : null;
      if (open) {
        const nl = t.indexOf('\n'), rest = t.slice(open[0].length, nl < 0 ? undefined : nl);
        // 閉じる行は、開いた記号と同じ文字で同じ長さ以上、後ろは空白だけ。空白だけのまま行が途切れていれば、行の終わりまで待つ
        const closes = fence && open[0][0] === fence[0] && open[0].length >= fence.length && !rest.trim();
        // ``` で開く行は、後ろに ` が来るかどうかも行の終わりまで分からないので待つ（長すぎる行は待たない）
        if ((closes || !fence && open[0][0] === '`') && nl < 0 && !final && t.length <= marker.length + max) return out;
        if (!fence) { if (open[0][0] === '~' || !rest.includes('`')) fence = open[0]; }
        else if (closes) fence = '';
        out += buf.slice(0, buf.length - t.length); buf = t; state = 'text'; continue;
      }
      if (t.length < marker.length ? marker.startsWith(t) : t.startsWith(marker)) {
        if (t.length < marker.length) { if (final) { out += buf; buf = ''; } return out; }
        held = buf.slice(0, buf.length - t.length); buf = t; state = fence ? 'fmark' : 'mark'; continue;
      }
      out += buf.slice(0, buf.length - t.length); buf = t; state = 'text';
    }
  };
  return { feed(delta) { buf += delta; return run(false); }, end() { return run(true); } };
}
// 2つの印の切り取り（先頭の絵文字・最後の分かれ目）をつなぐ。どちらかが無ければもう一方だけを返す
function chainSplitters(a, b) {
  if (!a || !b) return a || b;
  return { feed: d => b.feed(a.feed(d)), end() { const rest = a.end(); return b.feed(rest) + b.end(); } };
}

// 本文を利用者へ流さない呼び出し（404の③は最後に JSON でまとめて返す）の送り口。
const discardEvents = () => {};

// 統合は本文を送る前だけ、もう一方の会社で一度答え直す。用途ごとの呼び出しにも同じ規則を使う。
// 送り口が discardEvents なら何も見せていないので、本文の途中で失敗しても答え直す。
// reaction（プロンプトへの絵文字を受け取る関数）を渡すと、答えの1行目に絵文字の印を書かせ、切り取って渡す（PROMPT_REACTION）。
// 答え直しの前の呼び出しが印だけ書いて失敗した場合も渡ることがあるので、1回だけ送るのは呼び出し側で守る。
// reaction.open が true なら、一覧の外の絵文字も選ばせる（PROMPT_REACTION.open_*）
// split（判断の分かれ目を受け取る関数）を渡すと、答えの最後の行に印を書かせて切り取り、答えが最後まで届いたときだけ渡す
// （答え直しの前の呼び出しの印は捨てる。SYNTHESIZER.split_rule）
async function synthesize({ env, messages, theme, signal, send, log, reasoningEffort, reaction = null, split = null }) {
  const { synthesizer: light, synthesizer_dark: dark } = DEFAULTS.models;
  const [primary, alternate] = theme === 'dark' ? [dark, light] : [light, dark];
  if (reaction) messages = withReactionRule(messages, !!reaction.open);
  if (split) {
    const at = messages.findIndex(m => m.role !== 'system');
    const rule = { role: 'system', content: SYNTHESIZER.split_rule };
    messages = at < 0 ? [...messages, rule] : [...messages.slice(0, at), rule, ...messages.slice(at)];
  }
  let emitted = false;
  for (const [attempt, model] of [primary, alternate].entries()) {
    const cfg = reasoningEffort ? { ...model, reasoning_effort: reasoningEffort } : model;
    if (signal?.aborted) throw stageError('synthesizer_call', 'cancelled', '統合応答が中断されました', { retryable: false });
    try {
      return await withTimeout(DEFAULTS.timeouts.synthesizer_ms, async parent => {
        const { ac, detach } = linkAbort(parent);
        let noText = false, completed = false;
        let first = setTimeout(() => { noText = true; ac.abort(); }, DEFAULTS.timeouts.synthesis_first_text_ms);
        const push = (event, value) => {
          if (ac.signal.aborted) return;
          if (event === 'integrated' && value.delta) { emitted = send !== discardEvents; clearTimeout(first); first = null; }
          send(event, value);
        };
        try {
          log('synthesizer_call', 'start', cfg.provider);
          const res = await callModel({ env, cfg, stream: true, signal: ac.signal, messages });
          if (ac.signal.aborted) { await res.body?.cancel().catch(() => {}); throw new Error('cancelled'); }
          if (!res.ok) {
            // 読まない本文は中止より先に閉じる（中止の後だと閉じる処理の失敗が誰にも拾われない）
            res.body?.cancel().catch(() => {}); ac.abort();
            throw stageError('synthesizer_call', `upstream_http_${res.status}`, `統合人格の呼び出しが失敗しました (HTTP ${res.status})`, { retryable: res.status >= 500 });
          }
          let point = null;
          const splitter = chainSplitters(reaction ? reactionSplitter(emoji => { if (!ac.signal.aborted) reaction(emoji); }, !!reaction.open) : null,
            split ? decisionPointSplitter(value => { point = value; }) : null);
          const answer = await readSynthesis(res.body, push, cfg.provider, ac.signal, splitter);
          if (split && point) split(point);
          completed = true;
          return answer;
        } catch (error) {
          if (noText) throw stageError('synthesizer_call', 'first_text_timeout', '統合応答の本文が始まりませんでした', { retryable: true });
          throw error;
        } finally {
          // 読み終えた回は中止しない。readSynthesis は終端の印で読むのをやめるので、上流の接続はまだ閉じていないことがある。
          // ここで中止すると、円建ての計量（usageMeter）が複製した本文から読む使用量まで捨てられ、予約のまま残る。
          // 自分の側の本文は readSynthesis が閉じ、複製の側は終端まで読んで閉じる
          clearTimeout(first); detach();
          if (!completed) ac.abort();
        }
      }, signal);
    } catch (error) {
      if (attempt || emitted || signal?.aborted) throw error;
      log('fallback', 'synthesizer', cfg.provider, error.envelope?.code || error.name || 'failed');
    }
  }
}

// ページ選びは呼び出しの開始から chat_wait_ms だけ待ち、間に合わなければ手元の結果（fallback）のまま進む。
const awaitPageChoice = (pagesPromise, fallback, signal) =>
  searchDeadline(SITE_SEARCH.chat_wait_ms, () => pagesPromise, signal).catch(() => fallback);

// いま開いているページへのリンクは出さない（ページ選びにも選ばないよう伝えてあるが、念のため）。
// 除いて空になったら「見当たらない」として扱う（結果がある扱いのまま空の一覧を渡さない）
function withoutCurrentPage(choice, page) {
  if (!choice || !page) return choice;
  const results = choice.results.filter(p => p.url !== page);
  return { ...choice, results, status: choice.status === 'results' && !results.length ? 'no_results' : choice.status };
}

// 討議と高速の回答：統合の前にページ選びを待ち、いま開いているページを除く（事実回答は Web の回答だけ待たずに始めるので別に書く）
async function settledPageChoice(pagesPromise, pageChoice, page, signal) {
  if (pagesPromise) {
    pageChoice = await awaitPageChoice(pagesPromise, pageChoice, signal);
    if (signal.aborted) throw searchFailure('cancelled');
  }
  return withoutCurrentPage(pageChoice, page);
}

// 答えの後に、選んだページへのリンクを送る（結果が無い回・止めた回は送らない）
function sendPages(send, pageChoice, signal) {
  if (pageChoice?.results.length && !signal?.aborted) send('pages', chatPageEvent(pageChoice));
}

// 統合人格・事実回答の履歴。個別人格の回答や採決の結果を統合人格の発言と取り違えないよう、文頭に話者・決議の注記を付ける。
function synthHistoryMessages(messages) {
  return messages.map(m => {
    if (m.role !== 'assistant') return m;
    const note = m.speaker ? '〔個別回答 ' + m.speaker + '〕\n' : magiHistoryNote(m.magi);
    return note ? { ...m, content: prependText(note, m.content) } : m;
  });
}

// 事実回答の入力は、本番と保存済み出典の評価で同じ順序から作る。
function factAnswerMessages({ cards, messages, langNote, theme = null, guide = null, personalization = null,
  pageChoice = null, siteOnly = false, research = false, rich = false, codeBlocks = false }) {
  return [
    { role: 'system', content: withLangNote(withCard(research ? { ...SYNTHESIZER, system_prompt: RESEARCH.system_prompt } : SYNTHESIZER,
      cards, PERSONA_CONTEXT.synth_header).system_prompt, langNote) },
    ...(theme && SYNTH_BIAS[theme] ? [{ role: 'system', content: SYNTH_BIAS[theme] }] : []),
    ...(guide ? [{ role: 'system', content: guide.synth }] : []),
    ...(pageChoice ? [{ role: 'system', content: siteSelectionNote(pageChoice) }] : []),
    { role: 'system', content: FACT_ANSWER.prompt + personalizationNote(personalization) },
    ...(siteOnly ? [{ role: 'system', content: FACT_ANSWER.site_prompt }] : []),
    { role: 'system', content: SYNTHESIZER.voice_rules },
    // Webの回答は出典の照合の契約（RESEARCH.answer_rules）を優先し、書式の指示を足さない
    ...(research ? [] : [{ role: 'system', content: rich ? (codeBlocks ? SYNTHESIZER.rich_rules_code : SYNTHESIZER.rich_rules) : SYNTHESIZER.brief_rule }]),
    ...synthHistoryMessages(imageOnlyLast(messages)),
  ];
}

// 画像だけの発言（本文が空）は、高速モードと同じ文（FAST_REPLY.image_only）を本文に置き、何を答えるかを渡す。
// 分類は画像から目的（research・site）を決めるので、事実回答にも空の本文が届きうる（Web検索には入らない。fresh を聞かないため）
function imageOnlyLast(messages) {
  const last = messages.at(-1);
  if (!last || last.role !== 'user' || contentText(last.content).trim() || !contentImages(last.content).length) return messages;
  return [...messages.slice(0, -1), { ...last, content: prependText(FAST_REPLY.image_only, last.content) }];
}

// 討議メモを渡さず、本人のカード・言語・検証済みページと会話だけで答える。
// reaction はプロンプトへの絵文字の受け口（synthesize）。Webの回答は出典照合の JSON で答えるので、Webを使えずに答え直した回だけ使う
async function runFactAnswer({ upstream, cards, messages, langNote, theme = null, guide = null,
  pageChoice = null, pagesPromise = null, page = null, siteOnly = false, research = false, rich = false, codeBlocks = false, personalization = null, replyLanguage = null, uiLanguage = 'en', ip = null, place = null, reaction = null, onWeb = null, signal, send, log }) {
  // ページ選びの待ちは呼び出しの開始から数える。Webの回答はページの一覧を使わないので、待たずに始めてリンクだけ後で出す。
  const pagesWait = pagesPromise ? awaitPageChoice(pagesPromise, pageChoice, signal) : null;
  if (pagesWait && !research) pageChoice = await pagesWait;
  if (signal?.aborted) throw searchFailure('cancelled');
  pageChoice = withoutCurrentPage(pageChoice, page);
  const options = { cards, messages, langNote, theme, guide, pageChoice, siteOnly, personalization, rich, codeBlocks };
  const input = factAnswerMessages({ ...options, research });
  const answer = research
    ? await researchAnswer({ upstream, messages: input, fallbackMessages: factAnswerMessages(options), theme, replyLanguage, uiLanguage, ip, place, reaction, onWeb, signal, send, log })
    : await synthesize({ env: upstream, messages: input, theme, signal, send, log, reasoningEffort: FACT_ANSWER.reasoning_effort, reaction });
  if (pagesWait && research) pageChoice = withoutCurrentPage(await pagesWait, page);
  sendPages(send, pageChoice, signal);
  return answer;
}

// Web検索の本文には通常統合と同じ会話・画像を渡す。印や出典の履歴はrequestBodyで落とす。
function researchRequestBody(cfg, messages, place = null) {
  // 推定所在地が使えない・無効の場合は、検索の会社にも所在地を指定しない。
  const location = place && place.country ? { type: 'approximate', country: place.country, ...(place.city ? { city: place.city } : {}),
    ...(place.region ? { region: place.region } : {}), timezone: place.timezone || RESEARCH.location.timezone } : null;
  if (cfg.provider === 'anthropic') return { ...requestBody(cfg, { messages, stream: true }),
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: RESEARCH.max_uses, ...(location ? { user_location: location } : {}) },
      { ...RESEARCH.fetch, name: 'web_fetch', allowed_callers: ['direct'], use_cache: false, citations: { enabled: true } }] };
  const instructions = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const input = messages.filter(m => m.role !== 'system').map(({ role, content }) => ({ role,
    content: (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map(part => part.type === 'text'
      ? { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text }
      : { type: 'input_image', image_url: part.image_url.url }) }));
  return { model: cfg.model, stream: true, store: false, instructions, input,
    reasoning: { effort: cfg.reasoning_effort }, max_output_tokens: cfg.max_tokens, max_tool_calls: RESEARCH.max_uses,
    tools: [{ type: 'web_search', ...(location ? { user_location: location } : {}) }], tool_choice: 'required', include: ['web_search_call.action.sources'] };
}

// 本文を JavaScript で描くページ（気象庁の台風・天気など）は HTML に本文が無い。取れた本文がごく少ない HTML の出典を
// 1回答につき1件だけ、Cloudflare Browser Run の /markdown で描画して本文を取り直す（RESEARCH.render）。
// 無料枠は全体で10秒に1回・1日10分なので、429・上限・失敗は今までどおり読めなかった出典のまま進む。
// 描画するのは researchSourceUrl を通った公開ページの URL だけで、利用者の質問や回答は送らない
async function renderThinSource(env, evidence, signal, log) {
  const cfg = RESEARCH.render;
  if (!env.BROWSER_RUN_API_TOKEN || !env.BROWSER_RUN_ACCOUNT_ID) return;
  const thin = evidence.filter(e => e.html && e.textChars < cfg.min_chars).sort((a, b) => a.textChars - b.textChars)[0];
  if (!thin) return;
  if (env.DB && await countUp(env.DB, 'render:global', utcDay(), cfg.daily_limit) == null) { log('research', 'render_limit'); return; }
  try {
    const markdown = await searchDeadline(cfg.timeout_ms, async stop => {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.BROWSER_RUN_ACCOUNT_ID}/browser-run/markdown`, {
        method: 'POST', signal: stop, headers: { Authorization: `Bearer ${env.BROWSER_RUN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: thin.finalUrl || thin.url, gotoOptions: { waitUntil: 'networkidle2', timeout: cfg.page_ms }, rejectRequestPattern: cfg.reject_patterns }),
      });
      // 失敗の理由は searchCode に入れる（ログは例外の文を残さないので、HTTP の状態をここで持たせる）
      if (!res.ok) { res.body?.cancel().catch(() => {}); throw searchFailure('render_http_' + res.status); }
      const data = JSON.parse(await readLimited(res, cfg.max_bytes, stop, cfg.timeout_ms));
      return data && data.success === true && typeof data.result === 'string' ? data.result : null;
    }, signal);
    if (!markdown) return;
    // 見出しの前置き（front matter）・画像・リンク先の URL は本文にしない（リンクは文字だけ残す）
    const text = markdown.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const content = researchSourceBlocks(text, false);
    const chars = content.blocks.reduce((n, b) => n + b.text.length, 0);
    if (chars <= thin.textChars) return;
    Object.assign(thin, content, { readable: true, textChars: chars, rendered: true });
    log('research', 'rendered', chars);
  } catch (e) {
    if (signal.aborted) throw searchFailure('cancelled');
    log('research', 'render_failed', e && (e.envelope?.code || e.searchCode || e.name));
  }
}

async function verifyResearchAnswer({upstream, messages, verifiedNow, result, cfg, replyLanguage, uiLanguage = 'en', place = null, signal, log = () => {}}) {
  const evidence = (await Promise.all(result.sources.items.map(item => readResearchSource(item, signal)))).filter(e => e.allowed);
  if (signal.aborted) throw searchFailure('cancelled');
  if (!evidence.length) throw stageError('upstream','research_no_public_source','公開された根拠を確認できませんでした',{retryable:true});
  await renderThinSource(upstream, evidence, signal, log);
  // アイコンは照合と並行して取り、照合が終わった時点で取れている分だけ付ける。取り残しは照合の終わりで止める
  const { ac: iconStop, detach: detachIcons } = linkAbort(signal);
  const iconFor = startSourceIcons(evidence, iconStop.signal);
  try { return withSourceIcons(await checkResearchEvidence({upstream, messages, verifiedNow, result, cfg, replyLanguage, uiLanguage, place, signal, evidence}), iconFor); }
  finally { iconStop.abort(); detachIcons(); }
}

async function checkResearchEvidence({upstream, messages, verifiedNow, result, cfg, replyLanguage, uiLanguage = 'en', place = null, signal, evidence}) {
  // 照合の材料からアイコンの候補と内部の印を外す（モデルへ送るのは出典の番号・題名・URL・本文の区画だけ）
  evidence = evidence.map(({icons, html, textChars, rendered, finalUrl, ...e}) => e);
  const limit = {bytes:RESEARCH.verify.reply_bytes, ms:RESEARCH.timeout_ms};
  const res = await callModel({env:upstream, ...researchVerificationRequest(cfg,messages,verifiedNow,result,evidence,replyLanguage,place),
    stream:false, signal, replyLimit:limit});
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw stageError('upstream','research_verification_http_'+res.status,'Web回答の根拠を確認できませんでした',{retryable:true});
  }
  const raw = await readLimited(res,limit.bytes,signal,limit.ms);
  if (signal.aborted) throw searchFailure('cancelled');
  const choice = JSON.parse(raw).choices?.[0], content = choice?.message?.content;
  if (choice?.finish_reason !== 'stop' || typeof content !== 'string') throw stageError('upstream','research_verification_incomplete','Web回答の根拠を確認できませんでした',{retryable:true});
  return verifiedResearchResult(JSON.parse(content),evidence,replyLanguage,uiLanguage);
}

// fallbackMessagesはWebの指示を含まない事実回答の入力。Webを使えないときはこちらで答える。
// onWeb（省略できる）は、Webで調べて照合した答えを返すときだけ呼ぶ。Webなしで答え直した回は、絵文字を統合の呼び出しが
// 選び終えている（[REACTION:-] で「付けない」と決めた回も含む）ので、呼び出し元が別の呼び出しで選び直さないための合図
async function researchAnswer({ upstream, messages, fallbackMessages = messages, theme, replyLanguage, uiLanguage = 'en', ip, place = null, reaction = null, onWeb = null, signal, send, log }) {
  const labelLanguage = researchLabelLanguage(replyLanguage, uiLanguage);
  const note = RESEARCH.limited_note[labelLanguage] || RESEARCH.limited_note.en;
  const withoutWeb = async reason => {
    if (signal.aborted) throw searchFailure('cancelled');
    log('research', reason);
    // 前置きは、答え直しの本文が届いてから先頭に付けて送る（答え直しも失敗したとき、前置きだけの回答を画面に残さない）
    let noted = false;
    const push = (event, data) => {
      if (!noted && event === 'integrated' && data && data.delta) { noted = true; send('integrated', { delta: note }); }
      send(event, data);
    };
    const text = await synthesize({ env: upstream, messages: fallbackMessages, theme, signal, send: push, log, reasoningEffort: FACT_ANSWER.reasoning_effort, reaction });
    return (noted ? note : '') + text;
  };
  if (upstream.DB) {
    const day = utcDay();
    if (signal.aborted) throw searchFailure('cancelled');
    // 1つの文で両方を進める（全体の上限で断った回は、利用者の枠も使わない）
    const counted = await countUpPair(upstream.DB, 'research:' + ip, 'research:global', day, RESEARCH.daily_limit, RESEARCH.global_daily_limit);
    if (counted.limited === 'ip') return withoutWeb('ip_limit');
    if (counted.limited) {
      upstream.onResearchLimit?.(day);
      return withoutWeb('global_limit');
    }
  }
  const verifiedNow = new Date(), verifiedAt = verifiedNow.toISOString();
  // 確認時刻はモデルに作らせず、本文と同じ履歴へ保存する。出典の時刻とは別。
  const checkedAt = (RESEARCH.checked_label[labelLanguage] || RESEARCH.checked_label.en) + verifiedAt + ' (UTC)\n';
  const input = researchMessages(messages, verifiedNow, place);
  const { synthesizer: light, synthesizer_dark: dark } = DEFAULTS.models;
  const primary = RESEARCH.primary_provider[theme === 'dark' ? 'dark' : 'light'];
  let emitted = false;
  for (const [attempt, model] of (primary === 'anthropic' ? [dark, light] : [light, dark]).entries()) {
    const cfg = { ...model, reasoning_effort: RESEARCH.reasoning_effort };
    if (signal.aborted) throw searchFailure('cancelled');
    try {
      const researchCall = async stop => {
        // 原案を表示する前に出典の実本文と照合する。未確認の値を先にストリームへ漏らさない。
        const reader = researchReader(cfg.provider, () => {}, RESEARCH.sources_max);
        let body = researchRequestBody(cfg, input, place);
        for (let paused = 0; ; paused++) {
          if (stop.aborted) throw searchFailure('cancelled');
          // Luna の失敗で予約が残っていても、Haiku は小さい検索・取得の枠を試せる。
          const smallerBody = upstream.usageMeter && cfg.provider === 'anthropic' && body.tools.some(tool => tool.max_uses > 1) ? {
            ...body, max_tokens: Math.min(body.max_tokens, 4096),
            tools: body.tools.map(tool => ({ ...tool, max_uses: 1,
              ...(tool.name === 'web_fetch' ? { max_content_tokens: Math.min(tool.max_content_tokens, 4000) } : {}) })),
          } : undefined;
          const res = await postUpstream(upstream, cfg, { body, smallerBody, stream: true, signal: stop,
            onRequestBody: sentBody => { body = sentBody; },
            endpoint: cfg.provider === 'openai' ? RESEARCH.openai_endpoint : PROVIDERS.anthropic.endpoint,
            missingKey: () => stageError('upstream', 'missing_api_key', 'Web検索のキーが未設定です', { retryable: false }) });
          if (!res.ok) {
            res.body?.cancel().catch(() => {});
            throw stageError('upstream', 'research_http_' + res.status, 'Web検索に失敗しました', { retryable: true });
          }
          const content = await readResearchResponse(res.body, reader, cfg.provider, stop);
          if (!reader.paused) return verifyResearchAnswer({upstream,messages:input,verifiedNow,result:reader.finish(),cfg,replyLanguage,uiLanguage,place,signal:stop,log});
          if (paused >= RESEARCH.max_pause_turns) throw stageError('upstream', 'research_pause_limit', 'Web検索が完了しませんでした', { retryable: true });
          body = { ...body, messages: [...body.messages, { role: 'assistant', content }] };
          reader.beginTurn();
        }
      };
      const result = await withTimeout(RESEARCH.timeout_ms, async parent => {
        // 失敗した回は上流の接続を切る。円建ての計量が本文を複製して読む間は、こちらが読むのをやめても接続が残り、
        // 上流が最後まで生成を続けて課金されうる。成功した回は切らない（計量が終端まで読む）
        const { ac: call, detach } = linkAbort(parent);
        try { return await researchCall(call.signal); }
        catch (error) { call.abort(); throw error; }
        finally { detach(); }
      }, signal);
      if (signal.aborted) throw searchFailure('cancelled');
      emitted = true;
      // 推定所在地を前提に答えたときは、確認日時の次の行にその前提を出す（違えば場所を書いて聞き直せるように）
      const checked = checkedAt + (result.placeUsed && place
        ? researchPlaceLabel(place, labelLanguage) + '\n' : '') + '\n';
      send('integrated',{delta:checked});
      if (signal.aborted) throw searchFailure('cancelled');
      send('integrated',{delta:result.text});
      if (signal.aborted) throw searchFailure('cancelled');
      if (result.sources.items.length) send('sources', { ...result.sources, marks: result.sources.marks.map(m => ({ ...m, at: m.at + checked.length })) });
      log('research', 'ok', cfg.provider, attempt, result.sources.items.length);
      if (onWeb) onWeb();
      return checked + result.text;
    } catch (error) {
      if (!signal.aborted && error.upstreamError && upstream.onUpstreamError) {
        const body = JSON.stringify({error:error.upstreamError});
        if (isBillingFailure(200, body, cfg.provider)) {
          await upstream.onUpstreamError(cfg.provider, new Response(body, {headers:{'Content-Type':'application/json'}}), {signal});
        }
      }
      if (signal.aborted || emitted) {
        if (error.name === 'ResearchStreamError') throw stageError('upstream', 'research_' + error.code, 'Web検索の回答を完了できませんでした', { retryable: true });
        throw error;
      }
      log('research', 'failed', cfg.provider, error.envelope?.code || error.code || error.name);
      if (attempt) return withoutWeb('both_failed');
    }
  }
}

// 悪意への返しには、ユーザーの本文・会話履歴・入力由来の言語sampleを渡さない。
// 両社失敗の固定文も、本文が始まる前だけ使う。closed/doneは正常完了後に呼び出し元が送る。
// 返り値は送った本文（成功なら生成した本文、両社失敗なら固定文）。404 の会話はこれを comment にする
async function replyToMalice({ env, cards, classified, uiLanguage, theme, signal, send, log }) {
  const p = withCard({ ...SYNTHESIZER, system_prompt: MALICE_REPLY.system_prompt }, cards, PERSONA_CONTEXT.synth_header);
  const language = classified.classification.reply_language;
  const replyCode = language.code === 'other' ? uiLanguage : language.code;
  const langNote = language.code === 'other' ? languageNote({ code: replyCode }) : classified.langNote;
  let emitted = false;
  const push = (event, data) => { if (event === 'integrated' && data.delta) emitted = true; send(event, data); };
  try {
    return await synthesize({ env, theme, signal, send: push, log, reasoningEffort: 'none',
      messages: [{ role: 'system', content: withLangNote(p.system_prompt + '\n\n' + MALICE_REPLY.output_rules, langNote) },
        { role: 'user', content: MALICE_REPLY.directions[classified.malice] }] });
  } catch (err) {
    if (emitted || signal.aborted) throw err;
    const fallback = MALICE_REPLY.fallback[Object.hasOwn(MALICE_REPLY.fallback, replyCode) ? replyCode : 'en'];
    send('integrated', { delta: fallback });
    return fallback;
  }
}

// 窓口の一覧（CRISIS.resources）。日本語の会話は国内の窓口、ほかは英語で国別の窓口
function crisisResources(code) {
  const r = CRISIS.resources[code === 'ja' ? 'ja' : 'en'];
  return '\n\n' + [r.heading, r.lines.join('\n'), ...r.notes].join('\n\n');
}

// 答えが窓口付きの返事か。Worker が足した一覧の全文を目印にする（見出しだけだと、ふつうの答えにも書かれうる）
function isCrisisReply(message) {
  if (message?.role !== 'assistant') return false;
  const text = contentText(message.content).replace(/\r\n?/g, '\n');
  return ['ja', 'en'].some(code => text.includes(crisisResources(code).trim()));
}
// 直前の答え（最後の2つの assistant のどちらか）が窓口付きの返事か
function followsCrisisReply(plainMessages) {
  return plainMessages.slice(0, -1).filter(m => m.role === 'assistant').slice(-2).some(isCrisisReply);
}

// 1日の上限・記録の失敗で断る文の後ろに足す窓口の1文（分類より前なので手元の規則だけで見る）。当たらなければ空。
// 言語は、引き継いだ会話の言語・かな・UI の言語（英字の文でなければ）の順で日本語か決め、ほかは英語
function crisisLimitNote(text, { replyLanguage = null, uiLanguage = null } = {}) {
  if (!crisisRule(text)) return '';
  const ja = replyLanguage?.code === 'ja' || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)
    || !replyLanguage && uiLanguage === 'ja' && !/[A-Za-z]{3,}/.test(text);
  return ' ' + CRISIS.limit_note[ja ? 'ja' : 'en'];
}

// つらい気持ちへの返し（CRISIS）。人格カード・呼び方・カスタム指示・記憶は渡さず、直近の会話の文字だけで静かに短く受け止める。
// 本文のあとに窓口の一覧を固定文で足す（続きの受け止めでも毎回）。両社とも本文の前に失敗したら固定文にし、
// 本文の途中で切れても窓口は付けて終える（この場面ではエラーで返事を消さない）。返り値は送った本文
async function replyToCrisis({ env, plainMessages, classified, uiLanguage, theme, signal, send, log }) {
  // 返事は会話の言語（other なら利用者の文の言語の指定）で書かせる。窓口は ja だけ国内、other を含むほかは英語の国別。
  // 両社失敗の固定文だけ、other のとき UI の言語を使う
  const code = classified.classification.reply_language.code;
  const fallbackCode = (code === 'other' ? uiLanguage : code) === 'ja' ? 'ja' : 'en';
  const history = plainMessages.filter(m => m.role === 'user' || m.role === 'assistant').slice(-CRISIS.history_messages)
    .map(m => ({ role: m.role, content: classifySlice(contentText(m.content), CRISIS.history_max_chars) }))
    .filter(m => m.content.trim());
  // 会話は利用者の発言から始める（先頭の答えは落とす）
  while (history.length > 1 && history[0].role !== 'user') history.shift();
  let text = '';
  const push = (event, data) => { if (event === 'integrated' && typeof data.delta === 'string') text += data.delta; if (event === 'integrated') send(event, data); };
  try {
    await synthesize({ env, theme, signal, send: push, log, reasoningEffort: 'none',
      messages: [{ role: 'system', content: withLangNote(CRISIS.system_prompt + '\n\n' + CRISIS.output_rules, classified.langNote) }, ...history] });
  } catch (err) {
    if (signal.aborted) throw err;
    log('crisis', 'reply_failed', err?.envelope?.code || err?.name);
    if (!text.trim()) {
      const fallback = CRISIS.fallback[fallbackCode];
      send('integrated', { delta: fallback });
      text = fallback;
    }
  }
  const block = crisisResources(code);
  send('integrated', { delta: block });
  return text + block;
}

// 非必須の役割は、HTTPの失敗と、応答の前の失敗（鍵の未設定・通信の失敗など）のとき、別の会社の答え直し先
// （DEFAULTS.models.aux_fallback）で一度呼び直す。利用者の停止・期限では呼び直さず、元のsignalの期限も延ばさない。
// 200で届いた応答（拒否・途中切れ・本文の解析の失敗）は呼び出し側の判定に任せる。
async function callAuxModel(options, log, purpose) {
  const fallback = DEFAULTS.models.aux_fallback;
  if (options.cfg.provider === fallback.provider) return callModel(options);
  // 複製したエラー本文が止まっても、元のHTTP接続を切ってから答え直す。
  // 非streamのAnthropicの成功はcallModel内で読み終わっている。ほかの会社の成功はここで読み切ってから接続を片付ける
  // （読まずに止めると、呼び出し側の res.json() が失敗する）。
  const { ac, detach } = linkAbort(options.signal);
  let failure;
  try {
    const res = await callModel({ ...options, signal: ac.signal });
    // 読み切った本文は展開済みなので、Content-Encoding・Content-Length を引き継がない
    if (res.ok && options.cfg.provider !== 'anthropic') return new Response(await res.text(), { status: res.status,
      headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json' } });
    if (res.ok || options.signal?.aborted) return res;
    // 読まない本文は中止より先に閉じる
    res.body?.cancel().catch(() => {});
    failure = `http_${res.status}`;
  } catch (error) {
    // 解析の失敗は200の本文が壊れていたもの（callModel が Anthropic の応答を読み替えるとき）
    if (options.signal?.aborted || error.name === 'SyntaxError') throw error;
    failure = error.envelope?.code || error.name || 'failed';
  } finally { detach(); ac.abort(); }
  log('fallback', purpose, options.cfg.provider, failure);
  return callModel({ ...options, cfg: { ...fallback, max_tokens: options.cfg.max_tokens } });
}

// 処理全体にタイムアウトを掛け、成功・失敗のどちらでもタイマーを解除する。
// ストリームは fetch の完了だけでなく、本文を読み終わるまでこの中で扱う。
// stop（利用者が止めた・接続が切れた）を渡すと、時間切れの前でもそこで止める。
async function withTimeout(ms, run, stop) {
  const { ac, detach } = linkAbort(stop);
  const id = setTimeout(() => ac.abort(), ms);
  try { return await run(ac.signal); }
  finally { clearTimeout(id); detach(); }
}

// 親の signal（省略できる）が止まったら一緒に止まる AbortController。detach は親への登録だけを外し、子は止めない
function linkAbort(parent) {
  const ac = new AbortController(), abort = () => ac.abort();
  if (parent?.aborted) ac.abort(); else parent?.addEventListener('abort', abort, { once: true });
  return { ac, detach: () => parent?.removeEventListener('abort', abort) };
}

// リアクションの登録・取り消し。認可は入口で共通に確認する。
async function handleReaction(request, env, { requestId, cors, log }) {
  let body;
  try { body = await readJsonLimited(request, DEFAULTS.reactions.max_request_bytes); }
  catch (err) { return inputError(err, requestId, cors); }

  const op = body.op === 'remove' ? 'remove' : 'add';
  if (body.conversation_mode === 'temporary') return httpError(403, { stage: 'bad_request', code: 'temporary_reaction_forbidden', message: '一時チャットは評価できません', retryable: false }, requestId, cors);
  const target = typeof body.target === 'string' ? body.target.slice(0, 40) : '';
  if (![...PERSONAS.map(p => p.codename), 'integrated'].includes(target)) {
    return httpError(400, { stage: 'bad_request', code: 'invalid_target', message: 'リアクション対象が不正です', retryable: false }, requestId, cors);
  }
  if (!env.DB) {
    log('reaction', 'skipped (no DB binding)');
    return httpError(500, { stage: 'internal', code: 'no_db', message: 'DB binding がありません', retryable: false }, requestId, cors);
  }

  const ip = requestIP(request);
  const now = new Date().toISOString();
  // 形の誤りは回数を使わずに返す。回数は登録と取り消しで別の枠（consumeReactionLimit）
  const limited = async () => {
    try { await consumeReactionLimit(env.DB, op, quotaKey(request), now); return null; }
    catch (err) { return httpError(err.envelope?.http_status || 500, toEnvelope(err, requestId), requestId, cors); }
  };

  // 取り消し：登録者だけが持つトークンのハッシュも照合する。IP の変化では所有権を失わない。
  if (op === 'remove') {
    const id = Number(body.id);
    const token = typeof body.delete_token === 'string' ? body.delete_token : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[a-f0-9]{64}$/.test(token)) {
      return httpError(400, { stage: 'bad_request', code: 'invalid_remove', message: 'id と登録時の削除トークンが必要です', retryable: false }, requestId, cors);
    }
    const blocked = await limited(); if (blocked) return blocked;
    try {
      const res = await env.DB.prepare(`DELETE FROM reactions WHERE id = ?1 AND target = ?2 AND delete_token_hash = ?3`).bind(id, target, await sha256(token)).run();
      const deleted = (res.meta && res.meta.changes) || 0;
      log('reaction', 'removed', target, id, `changes=${deleted}`);
      return jsonResponse({ ok: true, deleted, request_id: requestId }, cors);
    } catch (err) {
      log('reaction', 'db_error (remove)', err.message);
      return httpError(500, { stage: 'internal', code: 'reaction_db_error', message: 'リアクションの取り消しに失敗しました', detail: String(err.message).slice(0, 200), retryable: true }, requestId, cors);
    }
  }

  // 登録
  // 会話の保存（storeConversationTurn）と同じく、制御文字・双方向制御文字と < > を落としてから、サロゲートの途中で切らずに縮める
  const reaction = userReaction(body.reaction);
  const reqText = typeof body.request === 'string' ? classifySlice(storedText(body.request), 8000) : '';
  const resText = typeof body.response === 'string' ? classifySlice(storedText(body.response), 16000) : '';
  if (!reaction || !resText.trim()) {
    return httpError(400, { stage: 'bad_request', code: 'invalid_reaction', message: 'target, reaction, response は必須です', retryable: false }, requestId, cors);
  }
  const blocked = await limited(); if (blocked) return blocked;
  try {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const fingerprint = await sha256(JSON.stringify([target, reaction, reqText, resText]));
    const res = await env.DB.prepare(
      `INSERT INTO reactions (created_at, ip, target, reaction, request, response, delete_token_hash, fingerprint)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(ip, fingerprint) DO NOTHING RETURNING id`
    ).bind(now, ip, target, reaction, reqText, resText, await sha256(token), fingerprint).first();
    // 重複時は元の登録者の ID・トークンを渡さない（共有 IP の別利用者にも取り消せない）。
    const id = res && res.id;
    log('reaction', target, reaction, `id=${id}`);
    return jsonResponse({ ok: true, ...(id ? { id, delete_token: token } : { duplicate: true }), request_id: requestId }, cors);
  } catch (err) {
    log('reaction', 'db_error', err.message);
    return httpError(500, { stage: 'internal', code: 'reaction_db_error', message: 'リアクションの保存に失敗しました', detail: String(err.message).slice(0, 200), retryable: true }, requestId, cors);
  }
}

// チャットの入力検証。会話処理に入る前に送信量と履歴を確定する。
function cleanShared(value) {
  if (value == null) return null;
  const invalid = () => { throw stageError('bad_request', 'invalid_shared', '共有資料の形式または長さが不正です', { retryable: false }); };
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['title', 'url', 'text'].includes(k))) invalid();
  const out = {};
  for (const [key, limit] of [['title', SHARED.title_max_chars], ['url', SHARED.url_max_chars], ['text', SHARED.text_max_chars]]) {
    if (typeof value[key] !== 'string' || value[key].length > limit) invalid();
    out[key] = value[key].replace(replyControls, '').trim();
  }
  if (!out.title || !out.text) invalid();
  if (out.url) {
    try { const url = new URL(out.url); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid(); }
    catch (_) { invalid(); }
  }
  return out;
}
// 共有資料・添付を、見出しと JSON（本文から区切りを偽れない）で今回の質問の前に置く
function dataNote(header, data) { return header + '\n' + JSON.stringify(data) + '\n【今回の質問】\n'; }
function sharedNote(shared) { return dataNote(SHARED.header, shared); }

// parsed（省略できる）は WebSocket の入口で読んだ本文。上限はそちらで確かめてある
async function readChatInput(request, parsed = null) {
  const body = parsed || await readJsonLimited(request, DEFAULTS.input.max_request_bytes);
  const privacy = chatPrivacy(body);
  let messages = body.messages;
  const theme = (body.theme === 'light' || body.theme === 'dark') ? body.theme : null;
  const wantSuggest = body.suggest === true;
  const wantTitle = body.title !== false;
  const wantSitePages = body.site_pages === true;
  // 統合人格の答えを Markdown（段落・太字・見出し・箇条書き・表）で書かせるか（SYNTHESIZER.rich_rules）。
  // 描ける画面（トップページ・アプリ）だけが送る。付けない画面（配布済みの古いアプリ・DJ・404）は従来の短い平文のまま
  const richReply = body.rich_reply === true;
  // フェンスコードブロックを描ける新画面か（SYNTHESIZER.rich_rules_code）。付けない旧画面にはコードブロックを書かせない
  const codeBlocks = richReply && body.code_blocks === true;
  // 統合人格がプロンプトに絵文字で反応するか（PROMPT_REACTION）。描ける画面（トップページ・アプリ）だけが送る
  const wantReaction = body.prompt_reaction === true;
  // 一覧の外の絵文字も描ける画面か（PROMPT_REACTION.open_*）。印の無い配布済みのアプリは一覧の絵文字しか描かない
  const reactionOpen = wantReaction && body.prompt_reaction_open === true;
  // 討議の比較欄に出す判断の分かれ目（SYNTHESIZER.split_rule）を受け取れる画面か。印の無い配布済みの画面には書かせない
  const decisionPoint = richReply && body.decision_point === true;
  // 高速モード（FAST_REPLY）。入力欄で「高速」を選んだ画面だけが送る。それ以外の値は通常（討議）として扱う
  const fast = body.reply_mode === 'fast';
  // 会話を D1 に保存するか（CONVERSATION_STORE）。設定でオフにしていない新しい画面だけが送る。一時チャットでは保存しない
  const storeConversation = body.conversation_storage === true;
  const conversationId = typeof body.conversation_id === 'string' && CONVERSATION_STORE.conversation_id_re.test(body.conversation_id) ? body.conversation_id : null;
  // いま開いているページ（トップページは '/'、アプリは 'app'）。送った画面だけにサイト案内を足す。
  // 値はサイトの索引を引くのに使うだけで、プロンプトには入れない。形が違えば送らなかったものとして扱う
  const page = typeof body.page === 'string' && body.page.length <= SITE_GUIDE.page_max_chars
    && (body.page === 'app' || (body.page.startsWith('/') && /^[a-z0-9/-]+$/i.test(body.page))) ? body.page : null;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw stageError('bad_request', 'invalid_messages', 'messages は1件以上の配列が必要です', { retryable: false });
  }
  // 検証の前に trim する（画像枚数の上限は実際に上流へ送るぶんに対して数える）
  if (messages.length > DEFAULTS.history_max_messages) messages = messages.slice(-DEFAULTS.history_max_messages);
  // content は文字列 or パート配列。本文と人格の過去の意見を正規化する
  const counters = { total: 0, imageBytes: 0, text: 0, attachment: 0 };
  messages = messages.map(m => normaliseMessage(m, counters));
  // パーソナライズも記憶と同じく履歴の合計に数えない（chatPrivacy が文字数を検査済みの別枠）。JSON の大きさだけを確かめる
  if (privacy.personalization && JSON.stringify(privacy.personalization).length > 10000) {
    throw stageError('bad_request', 'text_too_long', '本文は 10000 文字までです', { retryable: false });
  }
  // 記憶は履歴の合計に数えない。chatPrivacy が件数・1件・合計の文字数（MEMORY）で検査済みの別枠で、
  // 画面は履歴を件数でしか切らないので、数えると記憶が多い利用者だけ長い会話が history_too_long で続けられなくなる
  if (messages[messages.length - 1].role !== 'user') {
    throw stageError('bad_request', 'last_not_user', '最後の message は role:"user" である必要があります', { retryable: false });
  }
  // DJ の状況説明は本文に紛れ込ませず、専用の上限で検証してから先頭の質問へ添える。
  // 予測には添える前の会話と状況説明を別に渡す（ユーザーの発言に混ぜると、状況説明の回答ルールを予測がなぞる）
  // 出力の言語は状況説明を足す前の会話で決める（状況説明は日本語なので、足した後だと日本語に見える）
  // 添付は上流へ送る会話（fullMessages）でだけ文字に開く。分類・言語・検索語・予測に使う plainMessages からは外す
  const plainMessages = messages.map(withoutAttachments), fullMessages = messages.map(expandAttachments);
  messages = fullMessages;
  const shared = cleanShared(body.shared);
  // 分類の印（classification_state）を送らないのは 4.0 以前の配布済み APK だけ。旧契約の分岐は持たず、更新を案内して断る
  if (body.classification_state !== true) throw stageError('bad_request', 'app_update_required', APP_UPDATE_REQUIRED, { retryable: false, http_status: 409 });
  const factMode = body.fact_mode === true;
  let context = null;
  if (body.context != null) {
    if (typeof body.context !== 'string') throw stageError('bad_request', 'invalid_context', 'context は文字列である必要があります', { retryable: false });
    checkText(body.context, DEFAULTS.input.context_max_chars, counters);
    context = body.context;
  }
  const first = messages.findIndex(m => m.role === 'user');
  const withContext = list => context === null ? list : list.map((m, i) => i === first ? { ...m, content: prependText(context + '\n', m.content) } : m);
  messages = withContext(messages);
  const entry = body.entry === 'dj-request' ? 'dj-request' : 'chat';
  // 明示された宛先と本文先頭のメンションが一致した一般会話だけ。任意のモデル名は受け付けない。
  const mention = /^@(\S+)\s+\S/u.exec(contentText(plainMessages.at(-1).content).trim());
  const directPersona = fast && entry === 'chat' && mention && mention[1] === body.direct_persona
    && PERSONAS.some(p => p.codename === mention[1]) ? mention[1] : null;
  const replyLanguage = cleanReplyLanguage(body.reply_language);
  const seed = !replyLanguage
    ? typeof body.language_seed === 'string' ? body.language_seed : classifySlice(contentText(plainMessages.find(m => m.role === 'user').content), INTENT_CLASSIFY.language_seed_max_chars)
    : null;
  if (seed !== null) checkText(seed, INTENT_CLASSIFY.language_seed_max_chars, counters);
  // 共有資料は最後の発言の頭に添える。討議・議題は状況説明なしの会話に添え、サイト検索の語には含めない。
  const withShared = list => shared ? list.map((m, i) => i === list.length - 1 ? { ...m, content: prependText(sharedNote(shared), m.content) } : m) : list;
  const searchText = contentText(withContext(plainMessages).at(-1).content);
  return { messages: withShared(messages), plainMessages, fullMessages, discussMessages: withShared(fullMessages), searchText, context, theme, wantSuggest, wantTitle, wantSitePages, richReply, codeBlocks, wantReaction, reactionOpen, decisionPoint, fast, storeConversation, conversationId, page,
    ...privacy, locationEnabled: body.location_enabled !== false,
    devicePlace: body.location_enabled === false ? null : devicePlace(body.device_location),
    shared, directPersona, factMode, clarify: body.clarify === true, magiPanel: body.magi_panel === true, entry, replyLanguage, seed, uiLanguage: body.ui_language === 'en' ? 'en' : 'ja' };
}

function siteSelectionNote(choice) {
  if (choice.status === 'failed') return SITE_SEARCH.failed_note;
  return SITE_SEARCH.synth_header + '\n' + SITE_SEARCH.answer_note + '\n' + JSON.stringify({
    // usageの無いページはJSON.stringifyが項目ごと落とす
    status: choice.status, pages: choice.results.map(({ title, description, url }) => ({ title, description, usage: SITE_SEARCH.usage[url] })),
  });
}

const notVotable = reason => ({ text: '', votable: false, reason });

async function createMotion(env, plainMessages, langNote, signal, log) {
  try {
    const last = plainMessages.at(-1), ref = plainMessages.slice(-3, -1);
    const reference = ref.length === 2 && ref[0].role === 'user' && ref[1].role === 'assistant'
      && ref.every(m => contentText(m.content).length <= MAGI_MODE.motion_reference_max_chars)
      ? ref.map(m => ({ role: m.role, text: contentText(m.content) })) : [];
    const res = await callAuxModel({ env, cfg: DEFAULTS.models.motion, stream: false, signal, response_format: MAGI_MODE.motion_format,
      messages: [{ role: 'system', content: withLangNote(MAGI_MODE.motion_prompt, langNote) },
        { role: 'user', content: JSON.stringify({ latest: contentText(last.content), has_image: !!contentImages(last.content).length, reference }) }] }, log, 'motion');
    if (!res.ok) { res.body?.cancel().catch(() => {}); throw new Error('motion_http'); }
    const c = (await res.json()).choices?.[0];
    if (c?.finish_reason !== 'stop') throw new Error('motion_incomplete');
    const v = JSON.parse(c.message.content);
    if (v.votable === false) return notVotable('not_votable');
    const text = v.votable === true && cleanMotion(v.motion);
    if (!text) throw new Error('invalid_motion');
    return { text, votable: true };
  } catch (e) { log('motion', 'failed', e.name); return notVotable('failed'); }
}

// 討議の第2回：他の人格の初回意見を踏まえて、自分の考えを更新させる
function rebuttalText(lastUser, motion, own, others) {
  // 寄り添い寄りのモデルは他の意見に流されやすいので、賛同するにも自分の理由を求める
  return `${lastUser}${motion ? `\n【共通の議題】${motion}\n${MAGI_MODE.persona_rounds.debate}` : ''}\n\n[あなたの初回意見]\n${own}\n\n[討議メモ：他の人格の初回意見は以下。これを踏まえ、賛同・反論・補強のいずれかで自分の考えを更新せよ。賛同するなら自分の理由で述べ、自分の関心と価値観は手放さない。単なる繰り返しは避ける]\n${others}`;
}

// 討議の第3回以降：統合人格の問いに答えさせる
function followupText(lastUser, motion, round, own, others, ask) {
  return `${lastUser}${motion ? `\n【共通の議題】${motion}\n${MAGI_MODE.persona_rounds.followup}` : ''}\n\n[あなたのこれまでの意見]\n${own}`
    + (others ? `\n\n[他の人格のいまの意見]\n${others}` : '')
    + `\n\n[3人の議論をまとめる Shinya Takeda から、あなたへの問い（第${round}回）]\n${ask}`
    + '\n\n[この問いに、自分の関心と価値観から答えよ。考えが変わったなら変わったと言い、変わらないなら理由を足す。これまでの意見の繰り返しは避ける]';
}

// 第round回の前に討議を続けるかを決める判定のsystem。統合人格のカードと入力条件の検査を付ける
function judgeSystemPrompt({ motion, round, maxRounds, clarification, cards, langNote }) {
  const prompt = (motion ? MAGI_MODE.judge_prompt : DEBATE.system_prompt)(round - 1, maxRounds, !!clarification);
  return withLangNote(withCard({ ...SYNTHESIZER, system_prompt: prompt }, cards, PERSONA_CONTEXT.synth_header).system_prompt
    + '\n\n' + DEBATE.constraint_rules, langNote);
}

// 札が読めない発言は推測せず確定する。前回の有効票を使うかはmagiTallyが決める。
function resolveVotes(opinions, round, send) {
  for (const p of opinions) {
    const v = p.views.find(v => v.round === round && v.vote_state === 'pending');
    if (!v) continue;
    v.vote = null; v.vote_state = 'final';
    send('persona', { round, codename: p.codename, name: p.name, text: v.text, vote: null, vote_state: 'final' });
  }
}

// 人格の入力だけを組み立てる。呼び出し・回数・期限はrunDiscussionで管理する。
function discussionPersonas({ cards, motion, direct = false, guide, music, pageChoice, personalization, langNote }) {
  const personaPageNote = pageChoice ? '\n\n' + siteSelectionNote(pageChoice) : '';
  return PERSONAS.map(p => {
    const base = withCard({ ...p, magi: !!motion, direct: !!direct,
      system_prompt: (direct ? p.direct_system_prompt : p.system_prompt) + '\n\n' + p.role[direct ? 'direct' : motion ? 'magi' : 'chat'] }, cards);
    return { ...base, system_prompt: withLangNote(base.system_prompt
      + (guide ? '\n\n' + guide.persona : '')
      + (music ? '\n\n' + MUSIC_CONSULT.system_note : '')
      + personaPageNote + personalizationNote(personalization), langNote) };
  });
}

// 判定のメモと上限を含む討議記録。本文・改行の順序は統合への入力契約として保つ。
function discussionSynthesisText({ lastUser, lastRound, opinions, assessment, magiVerdict, motion, longDebate, maxRounds }) {
  return `${lastUser}\n\n[内部討議メモ：以下は各人格の初回意見と討議後の見解${lastRound > 2 ? '、自分が聞き返した問いへの答え' : ''}]\n${debateRecord(opinions)}`
    + (assessment ? `\n\n[討議を見た自分のメモ]\n${assessment}` : '')
    + (magiVerdict ? `\n\n【共通の議題と確定した採決】${motion}\n${JSON.stringify(magiVerdict)}\n採決は変更せず、その根拠を説明する。` : '')
    + (longDebate && lastRound === maxRounds ? `\n\n[${motion ? MAGI_MODE.synth_cap_note(maxRounds) : `討議は上限の${maxRounds}回で打ち切った。割れたままの点は、どれを取るか自分で決めて答える`}]` : '');
}

// role は統合の役割の指示。省くと討議の統合（採決なら採決の説明）。高速モードは FAST_REPLY.role を渡す
function discussionSynthesisMessages({ cards, motion, bias, guide, pageChoice, music, personalization, history, content, rich = false, codeBlocks = false, role = null }) {
  return [
    // 統合人格のカード（自己像）があれば骨格の後ろに足す。無ければ骨格だけ
    { role: 'system', content: withCard({ ...SYNTHESIZER, system_prompt: SYNTHESIZER.system_prompt + '\n' + (role || SYNTHESIZER.role[motion ? 'magi' : 'chat']) }, cards, PERSONA_CONTEXT.synth_header).system_prompt },
    ...(bias ? [{ role: 'system', content: bias }] : []),
    ...(guide ? [{ role: 'system', content: guide.synth }] : []),
    ...(pageChoice ? [{ role: 'system', content: siteSelectionNote(pageChoice) }] : []),
    ...(music ? [{ role: 'system', content: MUSIC_CONSULT.system_note }] : []),
    { role: 'system', content: SYNTHESIZER.voice_rules },
    // 採決の説明（MAGI）は従来の短い説明のまま
    ...(motion ? [] : [{ role: 'system', content: rich ? (codeBlocks ? SYNTHESIZER.rich_rules_code : SYNTHESIZER.rich_rules) : SYNTHESIZER.brief_rule }]),
    { role: 'system', content: SYNTHESIZER.constraint_rules + personalizationNote(personalization) },
    ...synthHistoryMessages(history),
    { role: 'user', content },
  ];
}

async function runDiscussion({ upstream, cards, plainMessages, messages = plainMessages, context = null, langNote,
  theme = null, shortDebate = true, guide = null, pageChoice = null,
  pagesPromise = null, page = null, music = false, motion = null, clarification = null, personalization = null, rich = false, codeBlocks = false, reaction = null,
  decisionPoint = false, signal, send, log }) {
  const history = messages.slice(0, -1);
  const lastContent = messages.at(-1).content;
  const lastUser = contentText(lastContent), lastImages = contentImages(lastContent);
  // 日本語のカードやDJの状況説明で出力言語が変わらないよう、systemと今回の本文の両方に指定する。
  const noteLang = c => langNote ? joinContent(c, langNote) : c;
  const personaTimeoutMs = lastImages.length ? DEFAULTS.timeouts.persona_vision_ms : DEFAULTS.timeouts.persona_ms;
  if (lastImages.length) log('vision', `images=${lastImages.length}`);
  // 揺らぎ：3人格の temperature を UI テーマで変える（light=1.0 / dark=1.3、未指定は既定）
  const personaTemp = theme ? PERSONA_TEMPERATURE[theme] : undefined;
  if (personaTemp != null) log('persona_call', 'temperature', theme, personaTemp);

  // 人格カード（サイト本文由来の「いまの中身」）とサイト案内を骨格プロンプトに足す。R2 は opinions 経由で同じものを使う
  const personas = discussionPersonas({ cards, motion, guide, music, pageChoice, personalization, langNote });

  // 人格ごとに呼び出し先の会社が違うので、1人格の失敗（相手側の障害・安全フィルター・時間切れ）では
  // 止めず、その人格を抜かして進める。画面のカードを「考え中」のまま残さないよう、欠けた回には印を送る。
  const absent = (p, round, reason) => {
    log('persona_call', p.codename, `r${round}`, 'dropped', reason && ((reason.envelope && reason.envelope.code) || reason.name || reason.message));
    const v = { round, text: PERSONA_ABSENT, absent: true, ...(motion ? { vote: null, vote_state: 'final' } : {}) };
    // 初回に欠けた人格は views を持たない（採決では票なしの欠席になる）
    if (motion) p.views?.push(v);
    send('persona', { ...v, codename: p.codename, name: p.name });
  };
  const respond = (p, round, raw, ask) => {
    const v = { round, text: raw, ...(motion ? parseVote(raw) : {}), ...(ask ? { ask } : {}) };
    send('persona', { round, codename: p.codename, name: p.name, text: v.text,
      ...(motion ? { vote: v.vote, vote_state: v.vote_state } : {}) });
    return v;
  };
  const votedText = v => motion ? `[${voteLabel(v.vote)}] ${viewBody(v)}` : v.text;
  const initialContent = motion ? withImages(`${lastUser}\n\n【共通の議題】${motion}\n${MAGI_MODE.persona_rounds.first}`, lastImages) : lastContent;

  // --- R1: 3人格が並列に初回意見（互いの意見は見ない）---
  // 各人格の意見は回ごとに views（[{ round, text, ask }]）へ積む。最後の要素がいまの考え
  const debateStarted = Date.now();
  log('persona_call', 'round1 start');
  const r1 = await withTimeout(personaTimeoutMs, signal =>
    Promise.allSettled(personas.map(async (p) => {
      // 人格ごとの履歴（自分の過去の意見だけが assistant。統合人格の回答は前回の文脈として user 側に付ける）
      const text = await fetchPersonaText(upstream, p, personaThread(p.codename, history, noteLang(initialContent)), signal, log, 1, personaTemp);
      const v = respond(p, 1, text);
      return { ...p, views: [v] };
    })), signal);
  const opinions = [];
  // pの他の人格の意見（第2回は初回、第3回以降はいまの考え。採決で欠けた回は、集計と同じく前の回の意見を引き継ぐ）
  const othersText = (p, view) => opinions.filter(o => o.codename !== p.codename)
    .map(o => `- ${o.name}（${o.codename}）: ${votedText(view(o))}`).join('\n');
  // 第1回を待つ間に止められたら、次の回（上流への送信・予算の予約）へ進まない
  if (signal.aborted) throw searchFailure('cancelled');
  r1.forEach((r, i) => {
    if (r.status === 'fulfilled') { opinions.push(r.value); return; }
    absent(personas[i], 1, r.reason);
  });
  // 全員が失敗したときだけエラーにする（時間切れなら外側の catch が upstream timeout にする）
  if (!opinions.length) throw r1[0].reason;
  log('persona_call', 'round1 ok', `personas=${opinions.length}`);
  if (motion) resolveVotes(opinions, 1, send);

  // --- R2: 各人格が他の人格のR1意見を踏まえて討議・更新 ---
  // 失敗した人格は初回意見のまま統合に回す。相手がいない（1人しか残っていない）ときは討議しない
  // 第2回以降の1回分。指定した人格に並列で聞き、失敗した人格はその回だけ欠ける。text が空なら呼ばない
  const runRound = async (round, asked, text) => {
    await withTimeout(personaTimeoutMs, signal =>
      Promise.all(asked.map(async ({ p, ask }) => {
        const msg = text(p, ask);
        if (!msg) return;
        try {
          const raw = await fetchPersonaText(upstream, p, personaThread(p.codename, history, withImages(noteLang(msg), lastImages)), signal, log, round, personaTemp);
          p.views.push(respond(p, round, raw, ask));
        } catch (e) { absent(p, round, e); }
      })), signal);
    // 第2〜5回のどの回を待つ間に止められても、集計・採決・統合の組み立てへ進まない
    if (signal.aborted) throw searchFailure('cancelled');
    if (motion) resolveVotes(opinions, round, send);
  };
  log('persona_call', 'round2 start');
  await runRound(2, opinions.map(p => ({ p })), p => {
    const others = othersText(p, o => o.views[0]);
    if (!others) return null;
    return rebuttalText(lastUser, motion, votedText(p.views[0]), others);
  });
  // 採決では第2回に欠けた人格も欠席の印を views に積むので、答えた数は欠席でない第2回の意見で数える
  log('persona_call', 'round2 ok', `personas=${opinions.filter(o => o.views.some(v => v.round === 2 && !v.absent)).length}`);

  // --- 第3回以降: 統合人格が回ごとの基準で判定し、掘る論点に答えられる人格にだけ聞き返す ---
  // 対応を宣言した画面だけ（DEBATE）。判定は第2〜4回の後で、第5回の後は判定せずに統合する。
  // 時間の予算を過ぎたら次の回を始めない。判定に失敗したらその時点の討議で統合する
  const longDebate = !!motion || !shortDebate;
  const maxRounds = longDebate && opinions.length > 1 ? DEBATE.max_rounds : 2;
  let assessment = '', lastRound = opinions.length > 1 ? 2 : 1;
  for (let round = 3; round <= maxRounds && !signal.aborted; round++) {
    if (Date.now() - debateStarted > DEBATE.budget_ms) { log('debate', `r${round}`, 'over budget'); break; }
    const judgement = await withTimeout(DEBATE.judge_ms, signal => fetchJudgement(upstream, {
      system: judgeSystemPrompt({ motion, round, maxRounds, clarification, cards, langNote }), input: (motion ? `【共通の議題】${motion}\n` : '') + judgeInput(plainMessages, context, opinions, langNote), active: opinions.map(o => o.codename), allowUser: !!clarification,
    }, signal, log), signal).catch(e => { if (signal.aborted) throw e; log('debate', 'judge', 'timeout'); return null; });
    if (signal.aborted) throw searchFailure('cancelled');
    if (judgement && judgement.assessment) assessment = judgement.assessment;
    log('debate', `after r${round - 1}`, judgement?.next_step || 'judge failed');
    if (judgement?.next_step === 'ask_user' && clarification) {
      send('clarify', { questions: judgement.questions, ...clarification });
      return null; // このターンは質問だけ。統合・予測は行わない。
    }
    // 答えるときも判定が済んだことを送る（画面の無通信の見張りは、何か届くたびに延びる。判定の待ちを統合の待ちに上乗せしない）
    if (!judgement || judgement.next_step !== 'ask_personas') { send('judge', { round: round - 1, action: 'answer' }); break; }
    // 判定を待つ間に予算を過ぎたら、聞き返さずに統合へ進む（予算の確認が判定の前だけだと、もう1回分の人格の呼び出しが走る）
    if (Date.now() - debateStarted > DEBATE.budget_ms) { log('debate', `r${round}`, 'over budget after judge'); send('judge', { round: round - 1, action: 'answer' }); break; }
    // 問いを先に画面へ出す（聞かれた人格のカードを「考え中」に戻す）
    const asked = judgement.persona_questions.map(q => ({ p: opinions.find(o => o.codename === q.target), ask: q.question }));
    send('ask', { round, max_rounds: maxRounds, questions: asked.map(({ p, ask }) => ({ codename: p.codename, name: p.name, text: ask })) });
    await runRound(round, asked, (p, ask) => followupText(lastUser, motion, round,
      p.views.map(v => `${viewLabel(v)}: ${votedText(v)}`).join('\n'), othersText(p, o => o.views.findLast(v => !v.absent) || o.views.at(-1)), ask));
    lastRound = round;
  }

  const magiVerdict = motion ? magiTally(Object.fromEntries(opinions.map(o => [o.codename, o.views])), lastRound) : null;
  log('discussion', 'complete', lastRound);
  if (magiVerdict) send('verdict', magiVerdict);

  // --- 統合コール（推論あり・stream）---
  const augmented = discussionSynthesisText({ lastUser, lastRound, opinions, assessment, magiVerdict, motion, longDebate, maxRounds });
  // 揺らぎ：UI テーマに応じて優先人格を少し強める（light=Strategist / dark=Enthusiast）
  const bias = !motion && theme ? SYNTH_BIAS[theme] : null;
  if (bias) log('synthesizer_call', 'bias', theme);

  pageChoice = await settledPageChoice(pagesPromise, pageChoice, page, signal);
  const synthMessages = discussionSynthesisMessages({ cards, motion, bias, guide, pageChoice, music, personalization, history, rich, codeBlocks,
    content: withImages(noteLang(augmented), lastImages) });

  // プロンプトへの絵文字も、討議を読んだ統合人格がこの答えと一緒に選ぶ（reaction）。
  // 判断の分かれ目は、書式のある画面が decision_point を送ったときだけ書かせる（採決が却下されて通常の討議になった回も含む）
  let point = null;
  const answer = await synthesize({ env: upstream, messages: synthMessages, theme, signal, send, log, reaction,
    split: rich && decisionPoint ? value => { point = value; } : null });
  log('synthesizer_call', 'ok');
  if (point && !signal.aborted) send('decision_point', { text: point });
  if (motion) send('integrated_end', {});
  sendPages(send, pageChoice, signal);
  return answer;
}

// 個別対話。通常討議の人格カード・言語・添付・履歴を共用し、統合を挟まない。出力上限が広いのでタイムアウトも本回答と同じ枠にする。
async function runPersonaAnswer({ upstream, cards, messages, langNote, theme, guide, pageChoice, pagesPromise,
  page, music, personalization, signal, send, log }, speaker) {
  // 1人格の答えがこの回の答えなので、高速回答の統合と同じくページ選びを待ってから人格に渡す（リンクだけ出して人格が知らない、にしない）
  pageChoice = await settledPageChoice(pagesPromise, pageChoice, page, signal);
  const person = discussionPersonas({ cards, direct: true, guide, music, pageChoice, personalization, langNote }).find(p => p.codename === speaker);
  const content = messages.at(-1).content;
  const thread = personaThread(speaker, messages.slice(0, -1), langNote ? joinContent(content, langNote) : content);
  const timeout = DEFAULTS.timeouts.direct_persona_ms;
  const answer = await withTimeout(timeout, child => fetchPersonaText(upstream,
    person, thread, child, log, 1, theme ? PERSONA_TEMPERATURE[theme] : undefined), signal);
  if (signal.aborted) throw searchFailure('cancelled');
  send('integrated', { delta: answer });
  sendPages(send, pageChoice, signal);
  return answer;
}

// 高速モード（FAST_REPLY）：3人格の討議・判定を省き、統合人格が会話から直接答える。
// 入力の組み方（カード・テーマの重み・サイト案内・音楽・書式・絵文字・履歴）は討議の統合と同じで、討議メモの代わりに今回の発言だけを渡す
async function runDirectAnswer({ upstream, cards, messages, langNote, theme = null, guide = null, pageChoice = null, pagesPromise = null,
  page = null, music = false, personalization = null, rich = false, codeBlocks = false, reaction = null, signal, send, log }) {
  const lastContent = messages.at(-1).content;
  const lastUser = contentText(lastContent), lastImages = contentImages(lastContent);
  const text = lastUser.trim() ? lastUser : FAST_REPLY.image_only;
  pageChoice = await settledPageChoice(pagesPromise, pageChoice, page, signal);
  log('discussion', 'fast');
  const synthMessages = discussionSynthesisMessages({ cards, motion: null, bias: theme ? SYNTH_BIAS[theme] : null, guide, pageChoice, music, personalization,
    history: messages.slice(0, -1), rich, codeBlocks, role: FAST_REPLY.role,
    content: withImages(langNote ? joinContent(text, langNote) : text, lastImages) });
  const answer = await synthesize({ env: upstream, messages: synthMessages, theme, signal, send, log, reasoningEffort: FAST_REPLY.reasoning_effort, reaction });
  log('synthesizer_call', 'ok');
  sendPages(send, pageChoice, signal);
  return answer;
}

// チャットのサイト案内とページ選び。人格カード（cardsPromise）も待って一緒に返す。
// サイトの索引（data/site-search.json）は、ページ選びとサイト案内で同じものを使う。カードを待つ前に取り始める。
// 停止フラグ（SITE_SEARCH_ENABLED）が true でなければ索引を読まない（サイト案内は場面の説明だけになる）
// signal は会話全体の停止、pageSignal はページ選びの停止（会話の終わりでも止める）。
async function chatSitePages({ env, ctx, log, cardsPromise, classification, motion, entry, page, wantSitePages, searchText, signal, pageSignal }) {
  const searchOn = env.SITE_SEARCH_ENABLED === 'true';
  const allowPages = !motion && entry !== 'dj-request' && classification.intent !== 'music' && classification.site_pages !== 'no' && wantSitePages;
  const wantPages = allowPages && wantSitePages && searchOn && env.DB && searchText.trim();
  const indexPromise = searchOn && env.DB && ((allowPages && page) || wantPages) ? getSitePages(ctx, 'ja', pageSignal).catch(() => null) : null;
  const cards = await cardsPromise;
  // サイト案内（画面が page を送ったときだけ）。3人格を長く待たせないよう、索引は短い期限で待つ。
  // 取れなければ一覧なしで、場面の説明だけを足す
  let guide = null;
  if (!motion && page && classification.intent !== 'music') {
    let pages = null;
    try { pages = await searchDeadline(SITE_GUIDE.wait_ms, () => indexPromise, signal); } catch (_) {}
    if (signal.aborted) throw searchFailure('cancelled');
    guide = siteGuide(page, pages);
    log('site_guide', page, guide.current ? 'known' : 'unknown', pages ? 'listed' : 'unlisted');
  }
  // ページ選びもこの分岐で始める。人格の討議は検索の取得待ちにしない。
  let pagesPromise = null;
  if (wantPages) {
    const searchEnv = searchUpstream(env, ctx, log, 'チャットのページ選び');
    pagesPromise = (async () => {
      const locale = classification.reply_language.code === 'ja' ? 'ja' : 'en';
      // 索引は日英の名前でキャッシュしてある。取得は上の1回で済んでいるので、ここは言語を選ぶだけ
      if (!await indexPromise) throw searchFailure('list_fetch');
      const pages = await getSitePages(ctx, locale, pageSignal);
      return selectSitePages({ query: searchSlice(searchText, SITE_SEARCH.chat_query_max_chars), locale, pages, current: guide && guide.current,
        purpose: classification.intent === 'site' ? 'requested' : 'auxiliary',
        signal: pageSignal, log, call: opts => callModel({ ...opts, env: searchEnv }) });
    })().catch(() => { log('site_search', 'omitted'); return null; });
  }
  // サイトを尋ねた質問だけは、選んだページを待ってから答える。
  let pageChoice = null;
  if (!motion && classification.intent === 'site' && pagesPromise) {
    pageChoice = await pagesPromise || { status: 'failed', results: [] };
    pagesPromise = null;
  }
  return { cards, guide, pageChoice, pagesPromise };
}

// 新契約のチャットと v2 の読み上げのログ（一時チャット設計 §4.3）。段階のほかは、出してよいと決めた項目だけを残す：
// 数値・真偽、ログに書く固定の語、設定の名前（会社・人格・テーマ・分類の問いと選択肢）、stageError のコード、
// 数値だけを差し込む定形（HTTP 状態・回・件数など）。それ以外の文字列は、短い英数字でも伏せる
// （上流のエラー本文・例外の文・要求由来の値は入力を映しうる）。新しい語をログに足したら、残すならここにも足す
const PRIVATE_LOG_WORDS = new Set([
  'start', 'ok', 'failed', 'fallback', 'complete', 'unavailable', 'timeout', 'upstream', 'incomplete', 'missing', 'omitted', 'HTTP', 'tokens', 'elapsed_ms',
  'round1 start', 'round1 ok', 'round2 start', 'round2 ok', 'dropped', 'fast', 'temperature', 'bias', 'synthesizer', 'title', 'suggest', 'motion',
  'judge', 'judge failed', 'over budget', 'over budget after judge', 'answer', 'ask_personas', 'ask_user',
  'known', 'unknown', 'listed', 'unlisted', 'results', 'no_results', 'alert_failed',
  'render_limit', 'rendered', 'render_failed', 'ip_limit', 'global_limit', 'both_failed',
  'limit', 'global', 'db_error', 'skipped (no DB binding)', 'mail failed', 'mail skipped (secret missing)',
  'stopped', 'cancelled', 'closed (ws)', 'stopped (ws)', 'no_request', 'too_large', 'duplicate_request', 'invalid_message',
  'unsigned', 'request_too_large', 'cache_hit', 'voice_missing', 'cache_failed', 'reaction',
  // つらい気持ちへの備え（replyToCrisis）の判定の出どころと、返事の失敗
  'jev', 'rule', 'reply_failed',
  // toEnvelope が stageError を通らずに作る未捕捉の例外の封筒（起動直後は STAGE_LOG_WORDS にまだ無い）
  'internal', 'internal_error',
  // stageError を通らずに作るコード（読み上げの失敗・照合の失敗・設定の検査）。stageError のコードは作った時点で覚えるが、
  // こちらは覚えないので固定で並べる（無いと v2 の読み上げ・新契約のログで障害の理由が [redacted] になる）
  'speech_timeout', 'speech_cancelled', 'speech_empty', 'speech_network', 'research_verification_invalid', 'invalid_privacy_request',
  // 本番確認の予算ガードが止めた理由（qa-budget.js の qaError。stageError を通らない）
  ...['image', 'image_dimensions', 'unplanned_upstream', 'request_size', 'invalid_plan', 'unplanned_case', 'already_claimed', 'ceiling']
    .map(reason => 'qa_budget_' + reason),
  // サイト案内の場面（トップページとアプリが送る page。ほかのパスは要求由来の値として伏せる）
  '/', 'app',
  // Web検索の1社目の失敗の理由（research.js の ResearchStreamError のコード）
  'invalid_stream', 'stream_error', 'invalid_block', 'no_url_search_result', 'pause_turn', 'empty_answer', 'no_citations',
  'light', 'dark', ...Object.keys(PROVIDERS), ...Object.keys(PROVIDER_NAMES), ...PERSONAS.map(p => p.codename), SYNTHESIZER.codename,
  ...Object.keys(INTENT_CLASSIFY.profiles), ...[INTENT_CLASSIFY.questions, INTENT_CLASSIFY.fact_questions]
    .flatMap(questions => Object.entries(questions).flatMap(([name, q]) => [name, ...Object.keys(q.criteria || {})])),
  // 円建ての計量（usage-cost.js）と精算・記憶の抜き出しの固定語
  'storage_read_failed', 'storage_write_failed', 'using last verified prices', 'estimate', 'refund', 'settle_error', 'invalid',
  // 例外は種類だけ（文は伏せる）
  'Error', 'TypeError', 'SyntaxError', 'RangeError', 'AbortError', 'TimeoutError',
]);
// alert:… は sendAlert の鍵（会社名・状態・固定の名前だけでできる）。…_http_<状態> は上流の HTTP 状態だけを差し込んだ失敗の理由
const PRIVATE_LOG_FORMS = /^(?:alert:[a-z-]+(?::(?:\d{3}|[a-z-]+))?|HTTP \d{3}|(?:after )?r\d{1,2}|(?:(?:render|speech|research)_)?http_\d{3}|(?:attempt|len|personas|cards|images|count)=\d+|finish_reason=(?:stop|length|content_filter|tool_calls|null|undefined)|\d{4}-\d{2}-\d{2})$/;
const privateLogValue = v => v == null || typeof v === 'number' || typeof v === 'boolean'
  || typeof v === 'string' && (PRIVATE_LOG_WORDS.has(v) || STAGE_LOG_WORDS.has(v) || PRIVATE_LOG_FORMS.test(v)) ? v : '[redacted]';
const privateLog = log => (stage, ...args) => log(stage, ...args.map(privateLogValue));

// 読み上げの署名（読み上げ設計§5.2）。読める文字が無い答え（URL・記号・コードだけ）は区切りが0件で、署名を送っても読み上げが 400 で終わるので null。
// 画面は区切りを取るたびに、答えの全文と署名を送り返す。受付の上限（SPEECH.request_bytes）を超える長い答えにも
// 署名を出さない（押しても 413 になる読み上げボタンを出さない）。区切りの番号は最大の桁で見積もる
async function speechEvent(env, spoken, lang, input, log) {
  if (!spoken.trim() || !speechParts(spoken, lang).length) return null;
  const options = input.privacyContract ? { version: 2, mode: input.conversationMode, lang } : undefined;
  const speech = { sig: await speechSign(env.SPEECH_SIGN_KEY, spoken, options),
    ...(options ? { sig_version: 2, conversation_mode: input.conversationMode } : {}), ...(lang ? { lang } : {}) };
  if (utf8Length(JSON.stringify({ text: spoken, part: SPEECH.max_parts, ...speech })) <= SPEECH.request_bytes) return speech;
  log('speech', 'request_too_large');
  return null;
}

// 通常チャットの利用量（MAGIトークン）を、利用者（IP）と全体で一緒に予約する（DEFAULTS.tokens.reserve。ふつうの討議の量なので、
// 同時に大量に送られても、終わりに合わせる前の会話の数は回数で数えていたころと同じくらいに収まる）。
// 残りが無い・DB の失敗なら断る応答を、予約できたら null を返す。使った量との差は会話の終わりに settlePair で合わせる
// note は断りの文の後ろに足す1文（つらい気持ちの窓口。crisisLimitNote）
// サイト全体の上限に達したことを管理者へ知らせる（鍵 alert:global で1日1通）。入口で断った回のほか、円建てで会話・404の続きの
// 途中に全体の予約で断られた回も送る（高い呼び出しが先に断られると、入口の判定に届くまで通知が遅れるため）
function alertGlobalLimit(env, ctx, log, day, costActive, redact = false) {
  const total = costActive ? MAGI_COST_GLOBAL_LIMIT / MAGI_COST_UNIT : DEFAULTS.global_daily_limit;
  const where = costActive ? 'workers/magi2/usage-cost.js の MAGI_COST_GLOBAL_LIMIT' : 'workers/magi2/personas.js の DEFAULTS.global_daily_limit';
  ctx.waitUntil(sendAlert(env, log, 'alert:global', `[MAGI] 本日のサイト全体の上限（${total} MAGIトークン）に達しました`, [
    `MAGI（magi2）の利用量が、UTC の ${day} に全利用者の合計で ${total} MAGIトークンに達しました。`,
    '今日（UTC）の残りは、どの利用者にも「本日の利用上限に達しました」と返しています。',
    'ふだんの利用を大きく超えているので、ログ（wrangler tail）で使われ方を確かめてください。',
    `上限は ${where} です。`,
  ], redact).catch(e => log('alert', 'failed', e && e.message)));
}

async function chatQuotaError(env, ctx, ip, day, { requestId, cors, log, note = '' }) {
  try {
    // 利用者と全体を一緒に数える。全体の上限で断る回は利用者の量も進めない（全体の上限の日に試すたび used が増えない）
    const costActive = env.MAGI_YEN_QUOTA === 'true';
    const current = costActive ? await readCostBalance(env.DB, ip, day, log, ctx) : null;
    const counted = costActive
      ? { count: current.used, limited: current.limited }
      : await countUpPair(env.DB, ip, 'global', day, DEFAULTS.daily_limit, DEFAULTS.global_daily_limit, DEFAULTS.tokens.reserve);
    const ipLimit = costActive ? MAGI_COST_IP_LIMIT / MAGI_COST_UNIT : DEFAULTS.daily_limit;
    log('rate_limit', ip, day, counted.count ?? 'limit');
    if (counted.limited === 'ip') {
      return httpError(429, {
        stage: 'rate_limit', code: 'daily_limit_exceeded',
        message: `本日の利用上限（${ipLimit} MAGIトークン/日）に達しました` + note,
        retry_after_day: day, legacy_url: 'https://tk.st/magi/', retryable: false,
      }, requestId, cors);
    }
    // 全利用者の合計にも1日の上限を掛ける。Origin は名乗れるので、IP を替えながら大量に呼ばれても費用に天井を作る。
    // 上限に達したらメールを送る（1日1通。ふだんの利用を大きく超えるので、使われ方を確かめる合図になる）
    if (counted.limited === 'global') {
      log('rate_limit', 'global', day, 'limit');
      alertGlobalLimit(env, ctx, log, day, costActive);
      return httpError(429, {
        stage: 'rate_limit', code: 'global_daily_limit_exceeded',
        message: '本日の利用上限に達しました。明日またお試しください' + note,
        retry_after_day: day, retryable: false,
      }, requestId, cors);
    }
  } catch (err) {
    log('rate_limit', 'db_error', err.message);
    return httpError(500, { stage: 'internal', code: 'ratelimit_db_error', message: 'レート制限の記録に失敗しました' + note, detail: String(err.message).slice(0, 200), retryable: true }, requestId, cors);
  }
  return null;
}

// transport（省略できる）を渡すと、SSE の代わりにその受け口へ同じイベントを送る（WebSocket の入口。読み上げ設計§6.2）。
// 受け口は { event(名前, data), comment(文字), end() }。入力の誤り・回数の超過は今と同じ HTTP の応答を返し、
// 受け口へ流し始めたら null を返す
async function handleChat(request, env, ctx, { requestId, cors, log, place = requestPlace(request), body = null }, transport = null) {
  let input;
  try { input = await readChatInput(request, body); }
  catch (err) { return inputError(err, requestId, cors); }
  if (input.privacyContract) log = privateLog(log);
  const features = privacyFeatures(env);
  if (input.privacyContract && (input.conversationMode === 'temporary' && !features.temporary_chat
    || input.personalization && !features.personalization
    || input.memory && !features.memory
    || input.temporaryPersonalization && !features.temporary_personalization)) return httpError(409, { stage: 'bad_request', code: 'privacy_feature_unavailable', message: 'この会話機能は現在利用できません', retryable: true }, requestId, cors);
  place = input.locationEnabled ? input.devicePlace || place : null;
  const { messages, plainMessages, fullMessages, discussMessages, searchText, context, shared, theme, wantSuggest, wantSitePages, richReply, codeBlocks, wantReaction, reactionOpen, fast, storeConversation, conversationId, page, factMode, clarify, magiPanel, entry, replyLanguage, seed, uiLanguage } = input;
  let langNote = null;
  // 送り手の IP と今回の発言（添付を外した形）。回数・回答・保存・タイトル・絵文字で同じものを使う
  // 回数は quota（IPv6 は /64）で数え、会話の保存には元の IP を使う
  const ip = requestIP(request), quota = quotaKey(request), lastPlain = plainMessages.at(-1);
  const qa = await qaGuard(env, () => {
    const last = fullMessages.at(-1).content;
    return { kind: 'chat', text: contentText(last), images: contentImages(last).map(p => p.image_url.url), historyMessages: plainMessages.length - 1 };
  }, { requestId, cors, log }, () => httpError(503, { stage: 'internal', code: 'evaluation_unavailable',
    message: '評価用の確認を行えませんでした', retryable: true }, requestId, cors));
  if (qa.response) return qa.response;
  // magiTokens: この会話で受け付けられた呼び出しの MAGIトークン（postUpstream が足す）。予約した日と同じ行に合わせる
  const tokens = { used: 0 }, tokenDay = utcDay();
  let reserved = false, costMeter = null;
  env = Object.assign(Object.create(qa.env), { privateChat: input.privacyContract, magiTokens: tokens });

  // 上流の呼び出しは、失敗を残高切れの通知に回す env で行う（bindings と secret は元の env から引き継ぐ）
  const upstream = Object.assign(Object.create(env), {
    onUpstreamError: (provider, res, { signal } = {}) => alertUpstream(env, log, provider, res, ctx, signal).catch(e => log('upstream_alert', 'failed', e && e.message)),
    // Web検索の全体の上限に当たった日。ほかの全体の上限と同じく1日1通だけ知らせる（その回はWebなしで答える）
    onResearchLimit: day => ctx.waitUntil(sendAlert(env, log, 'alert:research-global', `[MAGI] 本日のWeb検索の全体の上限（${RESEARCH.global_daily_limit}回）に達しました`, [
      `MAGI（magi2）のWeb検索が、UTC の ${day} に全利用者の合計で ${RESEARCH.global_daily_limit} 回を超えました。`,
      '今日（UTC）の残りは、Webで調べる質問にもWebなしで答えています（答えの先頭に、Webで確認できなかった旨を出します）。',
      'Web検索は通常の回答より単価が高いので、ログ（wrangler tail）で使われ方を確かめてください。',
      '上限は workers/magi2/personas.js の RESEARCH.global_daily_limit です。',
    ]).catch(e => log('alert', 'failed', e && e.message))),
  });
  const { ac: stop, detach: detachRequest } = linkAbort(request.signal);
  // 公開カードだけを並行取得し、分類APIは利用制限の確認後に開始する。
  const cardsPromise = getPersonaCards(ctx, log);
  const refuse = res => {
    stop.abort();
    detachRequest();
    return res;
  };

  // 3) rate_limit: IP×UTC日次（DB 未設定の dev では skip）
  if (env.DB) {
    // 送信の直後に取り消された要求で、利用者の回数を使わない（読む人はいないが、WebSocket の入口が読める形で断る）
    if (stop.signal.aborted) {
      log('client', 'stopped');
      return refuse(httpError(499, { stage: 'bad_request', code: 'cancelled', message: '要求が取り消されました', retryable: true }, requestId, cors));
    }
    // 上限で断る回も、つらい気持ちの打ち明け（手元の規則）には窓口の1文を添える。通常チャットだけ
    const note = entry === 'chat' ? crisisLimitNote(contentText(lastPlain.content), { replyLanguage, uiLanguage }) : '';
    const limited = await chatQuotaError(env, ctx, quota, tokenDay, { requestId, cors, log, note });
    if (limited) return refuse(limited);
    if (env.MAGI_YEN_QUOTA === 'true') {
      costMeter = await startCostMeter(env.DB, quota, tokenDay, log, ctx);
      upstream.usageMeter = costMeter;
    } else reserved = true;
  } else {
    log('rate_limit', 'skipped (no DB binding)');
  }

  const previousClarify = plainMessages.at(-2)?.role === 'assistant' ? plainMessages.at(-2).clarify : null;
  const originalQuestion = previousClarify && [...plainMessages.slice(0, -2)].reverse().find(m => m.role === 'user');
  const classifyImageAssetsResult = entry === 'chat' && env.CLASSIFY_IMAGES_ENABLED === 'true'
    ? classifyImageAssets(contentImages(lastPlain.content)) : null;
  const classifyTimeoutMs = classifyImageAssetsResult?.refs.length ? INTENT_CLASSIFY.image_timeout_ms : INTENT_CLASSIFY.timeout_ms;
  const classifyPromise = withTimeout(classifyTimeoutMs, signal => classifyQuery(upstream, {
    profile: entry, texts: plainMessages.filter(m => m.role === 'user').map(m => contentText(m.content)),
    seed, replyLanguage, uiLanguage, factMode, sharedTitle: shared?.title, imageAssets: classifyImageAssetsResult,
    clarification: originalQuestion ? { original_question: classifySlice(contentText(originalQuestion.content), INTENT_CLASSIFY.latest_max_chars),
      questions: previousClarify.questions, prior: { intent: previousClarify.intent, fresh: previousClarify.fresh } } : null,
  }, signal, log), stop.signal).then(value => ({ value }), error => ({ error }));

  // 4-5) SSE: 3人格（並列・欠けた人格は抜かして続ける。全員失敗でエラー）→ 統合（stream）
  // 利用者が止めた（画面の停止ボタン・タブを閉じた）ら、続きの呼び出しをまとめて止める。払うのは止めた時点までの分だけ
  const { ac: pageStop, detach: detachPages } = linkAbort(stop.signal);
  // 送り方（SSE か WebSocket）に関わらない本体。sink は { event, comment, end }
  const run = sink => {
      let closed = false, clarified = false;
      // 画面が integrated の差分をつないで保存するのと同じ文字列（読み上げの署名の対象。読み上げ設計§5.2）
      let spoken = '';
      const send = (event, data) => {
        if (closed || clarified && event === 'title') return;
        if (event === 'clarify') clarified = true;
        try {
          sink.event(event, data);
          if (event === 'integrated' && typeof data.delta === 'string') spoken += data.delta;
        } catch (_) {}
      };
      let pingTimer = null;
      const stopPing = () => { clearInterval(pingTimer); pingTimer = null; };
      // 予約した分を、この会話で使った MAGIトークンに合わせる（速い答えや呼び出しの無かった会話は予約を戻す）。
      // done・error を送る前に済ませ、画面が終わりを受けてすぐ読む利用量に今回の分を反映する。合わせた後の呼び出しは数えない
      let settled = !reserved;
      const settle = async () => {
        if (costMeter) return costMeter.finish();
        if (settled) return;
        settled = true;
        log('rate_limit', 'tokens', tokens.used);
        if (tokens.used !== DEFAULTS.tokens.reserve) await settlePair(env.DB, quota, 'global', tokenDay, tokens.used - DEFAULTS.tokens.reserve)
          .catch(e => log('rate_limit', 'settle_error', e && e.message));
      };
      const close = () => {
        stopPing(); stop.signal.removeEventListener('abort', close);
        if (!closed) { closed = true; try { sink.end(); } catch (_) {} }
      };
      stop.signal.addEventListener('abort', close, { once: true });
      if (stop.signal.aborted) close();
      else {
        sink.comment(' '.repeat(STREAM.padding_bytes - 3));
        pingTimer = setInterval(() => {
          if (!closed) { try { sink.comment(' ping'); } catch (_) { close(); } }
        }, STREAM.ping_ms);
      }

      ctx.waitUntil((async () => { try {
        if (input.privacyContract) send('session', { conversation_mode: input.conversationMode, personalization_applied: !!input.personalization,
          ...(input.memory ? { memory_applied: input.memory.length > 0 } : {}) });
        // 出力の言語（3人格・統合・討議の判定・タイトル・予測の全部に同じものを付ける）
        const classificationResult = await classifyPromise;
        if (classificationResult.error) throw classificationResult.error;
        const classified = classificationResult.value;
        if (stop.signal.aborted) throw searchFailure('cancelled');
        langNote = classified.langNote;
        const classification = classified.classification;
        // つらい気持ちへの備え（CRISIS）。悪意より先に見る。risk のとき、または直前が窓口付きの返事で none と言えないとき
        // 文字の無い発言（画像・ファイルだけ）は、続きでもこの経路にしない（返事の会話が利用者の発言で終わらなくなる）
        const crisis = entry === 'chat' && !!classified.crisis && !!contentText(lastPlain.content).trim()
          && (classified.crisis.level === 'risk' || classified.crisis.level !== 'none' && followsCrisisReply(plainMessages));
        // 討議の枠を描く画面（fact_mode を送る今の画面とアプリ）に、事実回答と同じく人格の枠を出させず、討議として保存させない
        if (crisis && factMode && classification) classification.mode = 'fact';
        // 高速モードは討議をしないので、採決（MAGI）にもしない
        if (classification) classification.magi_candidate = !crisis && !classified.malice && !fast && classification.mode !== 'fact' && env.MAGI_MODE_ENABLED === 'true' && magiPanel
          && entry === 'chat' && classification.votable === 'yes' && !!contentText(lastPlain.content).trim();
        const speaker = !crisis && !classified.malice && !(factMode && classification.mode === 'fact') ? input.directPersona : null;
        send('classification', speaker ? { ...classification, speaker } : classification);
        if (crisis) {
          // 本文は記録に残さない（分類の答えの出どころと確信度だけ）
          log('crisis', classified.crisis.level, classified.crisis.source, classified.crisisConfidence);
          await replyToCrisis({ env: upstream, plainMessages, classified, uiLanguage, theme, signal: stop.signal, send, log });
          if (stop.signal.aborted) throw searchFailure('cancelled');
          await settle();
          send('done', { request_id: requestId });
          close();
          return;
        }
        if (classified.malice) {
          log('malice', classified.malice, classified.maliceConfidence);
          const cards = await cardsPromise;
          await replyToMalice({ env: upstream, cards, classified, uiLanguage, theme, signal: stop.signal, send, log });
          if (stop.signal.aborted) throw searchFailure('cancelled');
          send('closed', { reason: 'malice' });
          await settle();
          send('done', { request_id: requestId });
          close();
          return;
        }
        const motionPromise = classification?.magi_candidate ? withTimeout(MAGI_MODE.motion_ms,
          signal => createMotion(upstream, discussMessages, langNote, signal, log), stop.signal)
          .catch(() => notVotable('failed')) : null;

        // --- タイトル要約：会話の初回ユーザー発言時のみ（手動タイトル指定の再生成を除く）、本流と並列で生成 ---
        // 状況説明を足す前の発言から作る（足した後だと、状況説明の回答ルールに従って答えを書いてしまう）
        let titlePromise = null;
        // 窓口付きの返事（タイトルを作らずに終える）しか無い会話も、初めての通常の答えでタイトルを作る
        if (input.wantTitle && input.conversationMode !== 'temporary' && !plainMessages.some(m => m.role === 'assistant' && !isCrisisReply(m))) {
          const titleTimeoutMs = contentImages(lastPlain.content).length ? DEFAULTS.timeouts.persona_vision_ms : DEFAULTS.timeouts.persona_ms;
          // pageStop は終わり方（確認質問・失敗）を問わず finally で止まるので、捨てた題の呼び出しも残さない
          titlePromise = withTimeout(titleTimeoutMs, signal => fetchTitle(upstream, lastPlain.content, langNote, signal, log, lastPlain.attachments), pageStop.signal)
            .then(t => { if (t) send('title', { text: t }); })
            .catch(() => {});
        }

        // --- 会話をまたぐ記憶：記憶がオンの通常チャットだけ、最新の発言から覚えることを本流と並列で抜き出す（MEMORIZER）---
        // 送るのは覚える候補だけで、保存は画面が端末に行う。確認質問で終えた回は捨てる（タイトルと同じ）
        let memoryPromise = null;
        if (input.memoryLearn && input.conversationMode === 'normal' && entry === 'chat' && contentText(lastPlain.content).trim()) {
          const previous = plainMessages.at(-2);
          memoryPromise = withTimeout(MEMORIZER.timeout_ms, signal => fetchMemoryNotes(upstream, {
            text: contentText(lastPlain.content), context: previous?.role === 'assistant' ? contentText(previous.content) : '', existing: input.memory || [],
          }, langNote, signal, log), pageStop.signal)
            .then(add => { if (add && add.length && !clarified) send('memory', { add }); })
            .catch(() => {});
        }

        // --- プロンプトへの絵文字：統合人格が答えと一緒に選ぶ（PROMPT_REACTION）。1回だけ送る（DJ の相談では付けない）---
        // open は一覧の外の絵文字も選ばせるか（synthesize が読む）
        let reacted = false;
        const reaction = wantReaction && entry === 'chat'
          ? Object.assign(emoji => { if (!reacted && !stop.signal.aborted) { reacted = true; send('prompt_reaction', { emoji }); } }, { open: reactionOpen })
          : null;
        const research = factMode && classification.mode === 'fact' && classification.intent === 'research' && classification.fresh === 'yes';
        // Webで調べて答えた回だけ true（上限・両社の失敗でWebなしに答え直した回は、統合の呼び出しが絵文字を選び終えている）
        let webAnswered = false;

        const motionEvent = motionPromise ? await motionPromise : null;
        if (stop.signal.aborted) throw searchFailure('cancelled');
        if (motionEvent) send('motion', motionEvent);
        const motion = motionEvent?.votable ? motionEvent.text : null;
        const shortDebate = !motion && !factMode && ['site', 'music'].includes(classification.intent);

        // ページ選びの呼び出しも、ほかの上流と同じく円建ての予約・精算（upstream.usageMeter）を通す
        const { cards, guide, pageChoice, pagesPromise } = await chatSitePages({ env: upstream, ctx, log, cardsPromise, classification, motion,
          entry, page, wantSitePages, searchText, signal: stop.signal, pageSignal: pageStop.signal });
        // 回答の経路は 事実回答 → 高速 → 討議 の順に決める（事実の問いは高速の指定より優先する。保存する mode も同じ判定を使う）
        const factAnswer = factMode && classification.mode === 'fact';
        const music = classification?.intent === 'music';
        const common = { upstream, cards, messages, langNote, theme, guide, pageChoice, pagesPromise, page,
          personalization: withMemory(input.personalization, input.memory), rich: richReply, codeBlocks, reaction, signal: stop.signal, send, log };
        const answer = factAnswer
          ? await runFactAnswer({ ...common, research, replyLanguage: classification.reply_language, uiLanguage, ip: quota,
              // 所在地で答えが変わらない・場所を書いた質問（分類の place が no）では、座標も推定した市・地域も検索の会社へ送らない
              place: classified.place === 'no' ? null : place,
              onWeb: () => { webAnswered = true; } })
          : speaker
          ? await runPersonaAnswer({ ...common, music }, speaker)
          : fast
          ? await runDirectAnswer({ ...common, music })
          : await runDiscussion({ ...common, plainMessages: discussMessages, context, shortDebate, motion,
              music: !motion && music, decisionPoint: input.decisionPoint,
              clarification: clarify && entry === 'chat' && !motion && !previousClarify
                ? { intent: classification.intent, fresh: classification.fresh || 'no' } : null });
        // 会話の保存。答えが出そろった時点で waitUntil に渡す。この後の予測・絵文字・タイトルを待つ間に切断されても書き終える。
        // answer が文字列なら最後まで生成済み（途中で止めた・切れた回答は readSynthesis や Web の回答が例外にする）なので、
        // 答えの後のページ選びの待ち（runFactAnswer）の間に切断されていても書く
        if (storeConversation && input.conversationMode !== 'temporary' && entry === 'chat' && typeof answer === 'string' && answer.trim()) {
          ctx.waitUntil(storeConversationTurn(env, { message: lastPlain, answer, ip, conversationId, theme,
            intent: classification?.intent || null, mode: motion ? 'magi' : speaker ? 'direct:' + speaker : fast && !factAnswer ? 'fast' : classification?.mode || null }, log));
        }
        // Webの回答は統合を通らないので、答えの後に別の呼び出しで絵文字を1回だけ選ぶ（予測と並列。done の前に待つ）
        const reactionPromise = reaction && webAnswered && !reacted && answer !== null
          ? withTimeout(PROMPT_REACTION.timeout_ms, signal => fetchPromptReaction(upstream, lastPlain.content, lastPlain.attachments, signal, log, reactionOpen), stop.signal)
            .then(emoji => { if (emoji) reaction(emoji); })
            .catch(() => {})
          : null;
        // 次の質問の予測：答え全体を読んでから作るので、答えの後に1回だけ。失敗しても会話は終える
        if (wantSuggest && answer !== null) {
          const text = await withTimeout(DEFAULTS.timeouts.suggest_ms,
            signal => fetchSuggestion(upstream, [...plainMessages, { role: 'assistant', content: answer }], context, langNote, signal, log), stop.signal);
          if (text) send('suggest', { text });
        }
        // 並列生成したタイトルが未送出なら送出を待つ（通常は既に完了）。確認質問で終えた回はタイトルを捨てるので待たない
        if (titlePromise && !clarified) await titlePromise;
        if (memoryPromise && !clarified) await memoryPromise;
        if (reactionPromise) await reactionPromise;
        // 読み上げの署名（読み上げ設計§5.2）。確認質問・DJ の相談・読み上げを止めているときは送らない（ほかの条件は speechEvent）
        if (!speaker && speechReady(env) && entry !== 'dj-request' && !clarified && !stop.signal.aborted) {
          const speech = await speechEvent(env, spoken, speechLanguage(classification?.reply_language?.code), input, log);
          if (speech) send('speech', speech);
        }
        // 確認質問で終えた回は、捨てるタイトル・記憶・ページ選びを先に止める（精算がそれらの応答を待たない）
        if (clarified) pageStop.abort();
        await settle();
        send('done', { request_id: requestId });
        close();
      } catch (err) {
        pageStop.abort();
        await settle();
        // 利用者が止めたときは、もう誰も読んでいないので何も送らない
        if (stop.signal.aborted) { log('client', 'stopped', err && (err.name || err.message)); close(); return; }
        // タイムアウト(AbortError)は upstream として表現
        if (err && err.name === 'AbortError') {
          const env2 = stageError('upstream', 'timeout', 'AI の応答がタイムアウトしました', { retryable: true });
          log('error', 'upstream', 'timeout');
          send('error', toEnvelope(env2, requestId));
        } else {
          const costLimited = costLimitOf(err);
          const e = costLimited
            ? toEnvelope(stageError('rate_limit', costLimited === 'ip' ? 'daily_limit_exceeded' : 'global_daily_limit_exceeded',
              '今日の利用枠が残り少ないため、回答を続けられません。', { retryable: false }), requestId)
            : toEnvelope(err, requestId);
          // 上限の案内は入力・上流のエラーを含まない固定文なので、新契約でもそのまま見せる（上限に気づけるように）
          if (input.privacyContract) { delete e.detail; if (!costLimited) e.message = '回答を受信できませんでした'; }
          if (costLimited === 'global') alertGlobalLimit(env, ctx, log, tokenDay, true);
          log('error', e.stage, e.code, e.message);
          send('error', e);
        }
        close();
      } finally {
        pageStop.abort();
        detachPages();
        detachRequest();
        await settle();
        if (costMeter) ctx.waitUntil(costMeter.finish());
      } })());
  };
  if (transport) { run(transport); return null; }
  const stream = new ReadableStream({
    cancel() { log('client', 'cancelled'); stop.abort(); },
    start(controller) {
      const enc = new TextEncoder();
      run({
        event: (event, data) => controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
        comment: text => controller.enqueue(enc.encode(':' + text + '\n\n')),
        end: () => controller.close(),
      });
    },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', 'Connection': 'keep-alive', 'X-Request-Id': requestId, ...cors },
  });
}

// --- WebSocket の入口（読み上げ設計§6.2）。通信を溜めるプロキシの下でも少しずつ届くよう、SSE と同じイベントを WebSocket で送る ---
// 開いた後の最初のメッセージ { type: 'chat', v: 1, body: <POST /magi2/chat と同じ JSON> } を1回だけ受け、今の handleChat に渡す。
// 各イベントは { event, data } のテキスト、10秒ごとに { event: 'ping' }。done・error の後は 1000 で閉じる。
// 入力の誤り・回数の超過は今の封筒（http_status を含む）を error で送ってから 1008 で閉じる。
// 画面の { type: 'stop' }・切断・エラーは、どれも SSE の切断と同じく続きの呼び出しを止める
function handleChatSocket(request, env, ctx, { requestId, cors, log }) {
  // Upgrade の値は大文字小文字を区別しない（RFC 6455 §4.2.1。プロキシが WebSocket に書き換えることがある）
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Upgrade Required', { status: 426, headers: cors });
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  const ac = new AbortController();
  let closed = false, started = false;
  const close = (code, reason) => {
    if (closed) return;
    closed = true; clearTimeout(firstTimer); ac.abort();
    try { server.close(code, reason); } catch (_) {}
  };
  const sendJSON = value => { if (closed) return; try { server.send(JSON.stringify(value)); } catch (_) { close(1011, 'send'); } };
  const fail = (envelope, httpStatus) => {
    sendJSON({ event: 'error', data: { ...envelope, http_status: httpStatus, request_id: requestId } });
    close(1008, 'error');
  };
  const firstTimer = setTimeout(() => {
    log('ws', 'no_request');
    fail({ stage: 'bad_request', code: 'ws_no_request', message: '要求が届きませんでした', retryable: true }, 408);
  }, STREAM.ws_first_message_ms);
  // compatibility_date が 2026-04-07 より前なので、相手の Close には自分で close() を返す
  server.addEventListener('close', () => { if (!closed) log('client', 'closed (ws)'); close(1000, 'closed'); });
  server.addEventListener('error', () => close(1011, 'error'));
  server.addEventListener('message', event => {
    // 画像付きの要求は数MBになるので、parse の前に POST と同じ上限で断る（文字数はバイト数以下なので、文字数で超えれば必ず超える）
    const data = typeof event.data === 'string' ? event.data : null, max = DEFAULTS.input.max_request_bytes;
    if (data && (data.length > max || data.length * 3 > max && utf8Length(data) > max)) {
      log('ws', 'too_large');
      fail(tooLarge().envelope, 413);
      return;
    }
    let message = null;
    try { message = data === null ? null : JSON.parse(data); } catch (_) {}
    if (message && message.type === 'stop') { log('client', 'stopped (ws)'); close(1000, 'stopped'); return; }
    if (started || !message || message.type !== 'chat' || message.v !== 1 || !message.body || typeof message.body !== 'object' || Array.isArray(message.body)) {
      log('ws', started ? 'duplicate_request' : 'invalid_message');
      fail({ stage: 'bad_request', code: started ? 'ws_duplicate_request' : 'ws_invalid_message', message: 'WebSocket の要求が不正です', retryable: false }, 400);
      return;
    }
    started = true; clearTimeout(firstTimer);
    // 入力の検査・回数は POST と同じ処理に任せる（本文は今の POST と同じ JSON。読み直さないよう parse 済みのまま渡す）
    const headers = { Origin: request.headers.get('Origin') || '' };
    if (request.headers.get('CF-Connecting-IP')) headers['CF-Connecting-IP'] = request.headers.get('CF-Connecting-IP');
    const chat = new Request(new URL('/magi2/chat', request.url), { method: 'POST', headers, signal: ac.signal });
    // 作り直した要求には通信元の情報（cf）が無いので、開いたときの要求から推定所在地を渡す
    ctx.waitUntil(handleChat(chat, env, ctx, { requestId, cors, log, place: requestPlace(request), body: message.body }, {
      event: (name, data) => sendJSON({ event: name, data }),
      comment: text => { if (text.trim() === 'ping') sendJSON({ event: 'ping' }); },
      end: () => close(1000, 'done'),
    }).then(async res => {
      if (!res) return;
      let envelope = null;
      try { envelope = (await res.json()).error; } catch (_) {}
      fail(envelope || { stage: 'internal', code: 'internal_error', message: '内部エラーが発生しました', retryable: true }, res.status);
    }, err => {
      log('ws', 'failed', err && err.name);
      fail({ stage: 'internal', code: 'internal_error', message: '内部エラーが発生しました', retryable: true }, 500);
    }));
  });
  return new Response(null, { status: 101, webSocket: client });
}

// --- 読み上げ（読み上げ設計§5.4）。Worker が署名した統合人格の回答だけを、区切りごとに Fish Audio で音声にする ---
// 音声は端末に保存させない（no-store）。同じ区切りは Cache API に入れ、2回目からは Fish Audio を呼ばず回数にも数えない。
// ログには区切りの数・バイト数・キャッシュの当否・所要時間だけを出し、文・署名・キーは出さない
const speechReady = env => env.SPEECH_ENABLED === 'true' && !!env.MAGI_FISH_AUDIO_API_KEY && !!env.SPEECH_SIGN_KEY;
const speechCache = () => typeof caches !== 'undefined' && caches.default ? caches.default : null;
async function handleSpeech(request, env, ctx, { requestId, cors, log }) {
  const headers = { ...cors, 'Cache-Control': 'no-store', 'Access-Control-Expose-Headers': 'X-Speech-Parts' };
  const fail = (status, stage, code, message, retryable = false) => httpError(status, { stage, code, message, retryable }, requestId, headers);
  if (!speechReady(env)) return fail(503, 'internal', 'speech_unavailable', '読み上げできませんでした', true);
  let body;
  try { body = await readJsonLimited(request, SPEECH.request_bytes); }
  catch (err) { return inputError(err, requestId, headers); }
  const { text, sig, part } = body && typeof body === 'object' ? body : {};
  if (typeof text !== 'string' || !text.trim() || typeof sig !== 'string' || !Number.isInteger(part) || body.lang != null && typeof body.lang !== 'string') {
    return fail(400, 'bad_request', 'invalid_speech_request', '読み上げの要求が不正です');
  }
  const speechOptions = body.sig_version === undefined && body.conversation_mode === undefined ? undefined
    : { version: body.sig_version, mode: body.conversation_mode, lang: body.lang };
  if (speechOptions && (speechOptions.version !== 2 || !['normal', 'temporary'].includes(speechOptions.mode))) return fail(400, 'bad_request', 'invalid_speech_contract', '読み上げの要求が不正です');
  if (speechOptions?.mode === 'temporary' && !privacyFeatures(env).temporary_chat) return fail(409, 'bad_request', 'privacy_feature_unavailable', '一時チャットの読み上げは現在利用できません');
  if (!await speechVerify(env.SPEECH_SIGN_KEY, text, sig, speechOptions)) {
    log('speech', 'unsigned');
    return fail(403, 'auth', 'speech_unsigned', 'この回答は読み上げできません');
  }
  const lang = speechLanguage(body.lang);
  if (speechOptions) { env = Object.assign(Object.create(env), { privateChat: true }); log = privateLog(log); }
  const parts = speechParts(text, lang);
  if (part < 0 || part >= parts.length) return fail(400, 'bad_request', 'speech_part_out_of_range', '読み上げの区切りが範囲外です');
  headers['X-Speech-Parts'] = String(parts.length);
  const started = Date.now();
  const cache = speechOptions?.mode === 'temporary' ? null : speechCache();
  const key = cache && new Request('https://workers.tk.st/magi2/speech-cache/'
    + await sha256([SPEECH.model, SPEECH.voice_id, SPEECH.params_version, lang || '', parts[part]].join('|')));
  if (cache) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) {
      log('speech', 'cache_hit', part, parts.length, Date.now() - started);
      return new Response(hit.body, { headers: { ...headers, 'Content-Type': 'audio/mpeg', 'X-Speech-Cache': 'hit' } });
    }
  }

  // 先読みの取り消しがキャッシュの照会と重なったら、回数を使わずに返す（直後の上流の呼び出しも 499 で終わる）
  if (request.signal.aborted) {
    log('speech', 'failed', 'speech_cancelled', Date.now() - started);
    return fail(499, 'upstream', 'speech_cancelled', '読み上げできませんでした', true);
  }
  // 回数は Fish Audio へ実際に送る区切りだけを数える（チャットの回数とは別。設計§5.5）
  if (env.DB) {
    try {
      const ip = quotaKey(request), day = utcDay();
      // 1つの文で両方を進める（全体の上限で断った区切りは、利用者の枠も使わない）
      const counted = await countUpPair(env.DB, 'speech:' + ip, 'speech:global', day, SPEECH.ip_daily_limit, SPEECH.global_daily_limit);
      if (counted.limited === 'ip') {
        log('speech', 'ip_limit', day);
        return fail(429, 'rate_limit', 'speech_limit_exceeded', '本日の読み上げの上限に達しました');
      }
      if (counted.limited) {
        log('speech', 'global_limit', day);
        ctx.waitUntil(sendAlert(env, log, 'alert:speech-global', `[MAGI] 本日の読み上げの全体の上限（${SPEECH.global_daily_limit}区切り）に達しました`, [
          `MAGI（magi2）の読み上げが、UTC の ${day} に全利用者の合計で ${SPEECH.global_daily_limit} 区切りを超えました。`,
          '今日（UTC）の残りは、どの利用者にも「本日の読み上げの上限に達しました」と返しています。',
          '無料版の公正利用の範囲を超えていないか、ログ（wrangler tail）で使われ方を確かめてください。',
          '上限は workers/magi2/personas.js の SPEECH.global_daily_limit です。',
        ]).catch(e => log('alert', 'failed', e && e.message)));
        return fail(429, 'rate_limit', 'speech_global_limit_exceeded', '本日の読み上げの上限に達しました');
      }
      // 回数を進めている間に取り消されたら、Fish Audio へ送らずに終え、進めた分を両方とも戻す。
      // 切断した要求の中の書き込みは打ち切られうるので、戻す書き込みは waitUntil に載せる
      if (request.signal.aborted) {
        ctx.waitUntil(countDownPair(env.DB, 'speech:' + ip, 'speech:global', day).catch(e => log('speech', 'db_error', e && e.message)));
        log('speech', 'failed', 'speech_cancelled', Date.now() - started);
        return fail(499, 'upstream', 'speech_cancelled', '読み上げできませんでした', true);
      }
    } catch (err) {
      log('speech', 'db_error', err && err.message);
      return fail(500, 'internal', 'speech_db_error', '読み上げできませんでした', true);
    }
  }

  // 最初の音声まで first_byte_ms・全体で total_ms。利用者が切ったら上流も止める
  const { ac: stop, detach: detachClient } = linkAbort(request.signal);
  const totalTimer = setTimeout(() => stop.abort(), SPEECH.total_ms);
  let firstTimer = setTimeout(() => stop.abort(), SPEECH.first_byte_ms);
  const cleanup = () => { clearTimeout(totalTimer); clearTimeout(firstTimer); detachClient(); };
  const upstreamFailed = (status, code) => { cleanup(); log('speech', 'failed', code, Date.now() - started); return fail(status, 'upstream', code, '読み上げできませんでした', true); };
  const call = () => fetch(SPEECH.endpoint, {
    method: 'POST', signal: stop.signal,
    headers: { Authorization: `Bearer ${env.MAGI_FISH_AUDIO_API_KEY}`, 'Content-Type': 'application/json', model: SPEECH.model },
    body: JSON.stringify({ text: parts[part], reference_id: SPEECH.voice_id, ...SPEECH.params, ...(lang ? { language: lang } : {}) }),
  });
  let res;
  try {
    res = await call();
    // 同時実行の上限（429）は1回だけ送り直す。有料のモデルへは切り替えない
    if (res.status === 429) {
      res.body?.cancel().catch(() => {});
      // 既に止めていたら待たない（abort の通知は済んでいて、待つと上の期限まで抜けられない）
      if (stop.signal.aborted) throw stop.signal.reason;
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, SPEECH.retry_429_ms);
        stop.signal.addEventListener('abort', () => { clearTimeout(t); reject(stop.signal.reason); }, { once: true });
      });
      res = await call();
    }
  } catch (err) {
    // 利用者の切断は 499、期限（stop を止めるのは期限か切断だけ）は 504、それ以外（DNS・TLS などの接続の失敗）は 502
    if (request.signal.aborted) return upstreamFailed(499, 'speech_cancelled');
    return stop.signal.aborted ? upstreamFailed(504, 'speech_timeout') : upstreamFailed(502, 'speech_network');
  }
  if (!res.ok || !res.body) {
    if ([401, 402, 403, 429].includes(res.status)) await alertUpstream(env, log, 'fishaudio', res.clone(), ctx, stop.signal).catch(e => log('upstream_alert', 'failed', e && e.message));
    // 声のモデルが消えた・非公開になった（400 {"message":"Reference not found"}。実装前確認§0.2）
    else if (res.status === 400 && /reference not found/i.test(await readLimited(res.clone(), 500, stop.signal, 2000))) {
      log('speech', 'voice_missing');
      ctx.waitUntil(sendAlert(env, log, 'alert:fishaudio:voice', '[MAGI] 読み上げの声のモデルが見つかりません', [
        `MAGI（magi2）の読み上げで、Fish Audio が声のモデル（${SPEECH.voice_id}）を見つけられませんでした（HTTP 400：参照先が見つかりません）。`,
        '声のモデルが消えたか、非公開になった可能性があります。読み上げは画面に「読み上げできませんでした」と返しています。',
        '声のモデルを作り直したら workers/magi2/personas.js の SPEECH.voice_id を直して出してください。止めるときは SPEECH_ENABLED を "false" にします。',
        '同じ通知は UTC の1日に1通です。',
      ]).catch(e => log('alert', 'failed', e && e.message)));
    }
    res.body?.cancel().catch(() => {});
    return upstreamFailed(502, 'speech_http_' + res.status);
  }

  // 空の本文だと名乗った応答は、流し始める前に失敗として返す（流し始めた後の空は、下の読み取りで失敗にする）
  if (res.headers.get('Content-Length') === '0') { res.body.cancel().catch(() => {}); return upstreamFailed(502, 'speech_empty'); }
  // 上流の本文を溜めずに流し、最後までそろったときだけキャッシュに入れる（途中で切れたもの・上限を超えたものは入れない）
  const reader = res.body.getReader();
  let chunks = cache ? [] : null;
  // 期限・切断で止めたら、上流が本文を閉じなくても読み取りを打ち切る（止めた後の終わりを完了と取り違えない）
  const aborted = new Promise((_, reject) => {
    const onAbort = () => reject(new Error('speech_aborted'));
    if (stop.signal.aborted) onAbort(); else stop.signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  let bytes = 0, finished = false;
  const finish = complete => {
    if (finished) return;
    finished = true; cleanup();
    log('speech', complete ? 'ok' : 'incomplete', part, parts.length, bytes, Date.now() - started);
    if (!complete || !chunks || !bytes) return;
    const audio = new Uint8Array(bytes); let at = 0;
    for (const c of chunks) { audio.set(c, at); at += c.byteLength; }
    ctx.waitUntil(cache.put(key, new Response(audio, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': `public, max-age=${SPEECH.cache_seconds}` } }))
      .catch(e => log('speech', 'cache_failed', e && e.message)));
  };
  const out = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        // 上流が 200 のまま空の本文を返した（一時的な障害）。空の音声をキャッシュに入れず（同じ区切りの読み上げが30日壊れる）、失敗として終える
        if (done && !bytes) { log('speech', 'failed', 'speech_empty', Date.now() - started); throw new Error('speech_empty'); }
        if (done) { controller.close(); finish(true); return; }
        clearTimeout(firstTimer);
        bytes += value.byteLength;
        if (chunks && bytes > SPEECH.cache_max_bytes) chunks = null;
        else if (chunks) chunks.push(value);
        controller.enqueue(value);
      } catch (err) {
        reader.cancel().catch(() => {});
        finish(false);
        controller.error(err);
      }
    },
    cancel() { stop.abort(); reader.cancel().catch(() => {}); finish(false); },
  });
  return new Response(out, { headers: { ...headers, 'Content-Type': 'audio/mpeg', 'X-Speech-Cache': 'miss' } });
}

// 更新履歴（data/magi-versions.json）。tk.st からも同梱分からも読めなければ、CORS 付きの 503 で返す
// （例外のまま返すと CORS ヘッダーの無い 500 になり、画面では原因の見えない失敗になる）
async function handleVersions(request, env, ctx, { requestId, cors, log, url }) {
  try {
    const history = await getVersionHistory(ctx);
    // 新画面（format=4）は全履歴を取得する。format=2・3の画面はX.Y.Zを検査で弾くので、その行を除く（全体を捨てさせない）。
    // 形式指定の無い配布済みAPKにはX.Yだけを返す。旧画面・配布済みAPK向けの60件上限は維持する。
    const format = url.searchParams.get('format');
    const styles = format === '4' ? null : ['2', '3'].includes(format) ? ['earlier', 'major', 'legacy'] : ['earlier', 'major'];
    const rows = styles ? history.versions.filter(row => styles.includes(versionStyle(row.version))) : history.versions;
    const data = { versions: ['3', '4'].includes(format) ? rows : displayVersions(rows) };
    // 取得に失敗した後（同梱・前回の版）は取り直しの間隔だけキャッシュさせる。画面もこの max-age に合わせて持つ
    return jsonResponse(data, cors, 200, { 'Cache-Control': `public, max-age=${versionHistoryMaxAge()}`, Vary: 'Origin' });
  } catch (err) {
    log('versions', 'unavailable', err && err.message);
    return httpError(503, { stage: 'internal', code: 'versions_unavailable', message: '更新履歴を読み込めませんでした', retryable: true }, requestId, cors);
  }
}

// スプラッシュの人格の説明：各人格がいま使っている LLM と、説明文（personas.js の PERSONA_GUIDE）
// モデルID・表示名の正本は config/ai-models.json で、週次の監視で更新されうるのでページには直書きしない。
// 説明文も画面に持たせない（トップページとアプリで食い違わず、アプリのリリースなしで直せる）。
// パスの名前はモデル名だけを返していた頃のまま（配布済みのアプリが provider / model を読みに来る）。
// 公開して困る情報ではないので認可は付けない（読めるのは CORS で許した Origin のページだけ）
function handleModels(request, env, ctx, { cors, url }) {
  // 配布済みの画面も model を表示するので、ここで表示名を返す。API 呼び出しは cfg.model のまま。
  // 実際に指定しているモデルIDも model_id として返し、エイリアスとの対応を確認できるようにする。
  const describe = (codename, cfg) => ({ provider: cfg.provider, provider_label: PROVIDERS[cfg.provider].label, model: cfg.display_name, model_id: cfg.model, ...PERSONA_GUIDE[codename] });
  const speech = speechReady(env), privacy = privacyFeatures(env);
  const body = {
    personas: Object.fromEntries(Object.entries(DEFAULTS.models.persona).map(([codename, cfg]) => [codename, describe(codename, cfg)])),
    synthesizer: describe(SYNTHESIZER.codename, DEFAULTS.models.synthesizer),
    themes: { light: describe(SYNTHESIZER.codename, DEFAULTS.models.synthesizer), dark: describe(SYNTHESIZER.codename, DEFAULTS.models.synthesizer_dark) },
    privacy: PRIVACY,
    // 画面はこれを見て読み上げのボタンを出す（読み上げ設計§7）。Worker の設定だけで全画面に出し入れできる
    // 一時会話の読み上げは、読み上げと一時会話の両方が使えるときだけ
    features: { speech, ...privacy, temporary_speech: speech && privacy.temporary_speech },
  };
  // Access-Control-Allow-Origin を要求の Origin で替えるので、キャッシュも Origin ごとに分ける
  return jsonResponse(body, cors, 200, { 'Cache-Control': url.searchParams.get('capabilities') === '1' ? 'no-store' : 'public, max-age=600', Vary: 'Origin' });
}

// 今日の利用量（IP×UTC日、通常チャットの上限。MAGIトークン）。アプリのヘッダーの円グラフが読む。数えずに読むだけ。
// 全利用者の合計の上限に達した日は、IPの量が残っていても送れないので global_full で知らせる。
// ?unit=token の画面にはトークンのまま unit: 'token' を付けて返す。付けない配布済みの画面は「回」と表示するので、
// 割合を保ったまま以前の回数の上限（DEFAULTS.tokens.legacy_limit）に換算して返す（上限に達するまでは満杯にしない）
async function handleUsage(request, env, ctx, { requestId, cors, log, authorized, url }) {
  const noStore = { ...cors, 'Cache-Control': 'no-store' };
  if (!authorized) {
    return httpError(401, { stage: 'auth', code: 'unauthorized', message: '許可されていない Origin です', retryable: false }, requestId, noStore);
  }
  const unavailable = () => httpError(503, { stage: 'internal', code: 'usage_unavailable', message: '利用回数を読み込めませんでした', retryable: true }, requestId, noStore);
  if (!env.DB) return unavailable();
  try {
    const day = utcDay(), limit = DEFAULTS.daily_limit;
    const unit = url?.searchParams.get('unit');
    const resets = new Date(day + 'T00:00:00Z'); resets.setUTCDate(resets.getUTCDate() + 1);
    if (env.MAGI_YEN_QUOTA === 'true') {
      const { used, ipFull, globalFull } = await readCostBalance(env.DB, quotaKey(request), day, log, ctx);
      // 残額が統合1回分を下回った日は、送っても答えられないので満杯として返す
      const bounded = ipFull ? MAGI_COST_IP_LIMIT : Math.min(used, MAGI_COST_IP_LIMIT);
      const scale = unit === 'token' ? limit : DEFAULTS.tokens.legacy_limit;
      const amount = unit === 'cost'
        ? { used: bounded / MAGI_COST_UNIT, limit: MAGI_COST_IP_LIMIT / MAGI_COST_UNIT, unit: 'cost' }
        : { used: bounded === MAGI_COST_IP_LIMIT ? scale : Math.min(scale - 1, Math.ceil(bounded * scale / MAGI_COST_IP_LIMIT)),
          limit: scale, ...(unit === 'token' ? { unit: 'token' } : {}) };
      return jsonResponse({ ...amount, day, resets_at: resets.toISOString(), global_full: globalFull }, noStore);
    }
    const read = key => env.DB.prepare('SELECT count FROM rate_limit WHERE ip = ?1 AND day = ?2').bind(key, day).first();
    const [row, total] = await Promise.all([read(quotaKey(request)), read('global')]);
    const used = Math.min(row ? row.count : 0, limit), legacy = DEFAULTS.tokens.legacy_limit;
    const amount = unit === 'token' || unit === 'cost' ? { used, limit, unit: 'token' }
      : { used: used >= limit ? legacy : Math.min(legacy - 1, Math.ceil(used * legacy / limit)), limit: legacy };
    return jsonResponse({ ...amount, day, resets_at: resets.toISOString(),
      global_full: !!total && total.count >= DEFAULTS.global_daily_limit }, noStore);
  } catch (err) {
    log('usage', 'db_error', err && err.message);
    return unavailable();
  }
}

// GETの入口。WebSocket（/magi2/ws）は Origin の確認が別なので fetch() に置く
const GET_ROUTES = new Map([
  ['/magi2/versions', handleVersions],
  ['/magi2/models', handleModels],
  ['/magi2/usage', handleUsage],
]);

// POSTの入口と、認可時に必要な違いだけを定義する。GET・WebSocketはそれぞれの契約で扱う。
const POST_ROUTES = new Map([
  ['/magi2/chat', { handle: handleChat }],
  ['/magi2/react', { handle: (request, env, _ctx, context) => handleReaction(request, env, context), reaction: true }],
  ['/magi2/bug-report', { handle: (request, env, _ctx, context) => handleBugReport(request, env, context) }],
  ['/magi2/site-search', { handle: handleSiteSearch, search: true }],
  ['/search/api/rank', { handle: handleSearchRank, search: true }],
  ['/search/api/click', { handle: (request, env, _ctx, context) => handleSearchClick(request, env, context), search: true }],
  // 止めているときは、認可より先に入口ごと無いものとして扱う。
  ['/magi2/speech', { handle: handleSpeech, enabled: env => env.SPEECH_ENABLED === 'true' }],
]);

export default {
  // 会話・リアクション・利用回数の削除は独立に両方とも走らせ（片方の失敗で、もう片方を止めない）、それぞれの結果をログに残す。
  // どちらかが失敗したら最後に例外で終え、Cron の実行結果も失敗にする（migration 0003 の未適用・D1 の一時的な失敗を、
  // ログを読まなくても見つけられるようにする。黙って成功扱いにすると、会話や IP が保持期限を超えて残る）
  async scheduled(event, env, _ctx) {
    const jobs = [['conversation_cleanup', cleanupConversationTurns], ['reaction_cleanup', cleanupReactions], ['rate_limit_cleanup', cleanupRateLimits]];
    const results = await Promise.allSettled(jobs.map(([, job]) => job(env, event.scheduledTime)));
    const failed = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') console.log(jobs[i][0], 'ok');
      else { console.error(jobs[i][0], 'failed', r.reason && r.reason.message); failed.push(jobs[i][0]); }
    });
    if (failed.length) throw new Error(`scheduled cleanup failed: ${failed.join(', ')}`);
  },
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    const requestId = crypto.randomUUID();
    const log = (...a) => console.log(requestId, ...a);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    // WebSocket の入口（読み上げ設計§6.2）。WS_ENABLED が "true" のときだけ開く。ブラウザの WebSocket は見出しを足せないので
    // x-api-key は使わず、許可した Origin だけを受ける（Cookie を使わないので、Origin の確認が CSWSH の対策を兼ねる）
    if (request.method === 'GET' && url.pathname === '/magi2/ws') {
      if (env.WS_ENABLED !== 'true') return httpError(404, { stage: 'bad_request', code: 'not_found', message: 'Not Found', retryable: false }, requestId, cors);
      if (!isAllowedOrigin(origin)) {
        log('auth', 'rejected (ws)', origin);
        return httpError(403, { stage: 'auth', code: 'forbidden_origin', message: '許可されていない Origin です', retryable: false }, requestId, cors);
      }
      return handleChatSocket(request, env, ctx, { requestId, cors, log });
    }
    // 許可した Origin のページか、サイト外から API キーを付けた呼び出し（利用回数と POST の入口で使う）
    const authorized = isAllowedOrigin(origin) || sameSecret(request.headers.get('x-api-key'), env.CLIENT_API_KEY);

    const getRoute = request.method === 'GET' ? GET_ROUTES.get(url.pathname) : null;
    if (getRoute) return getRoute(request, env, ctx, { requestId, cors, log, url, authorized });

    // 存在する POST の入口だけを、chat / react 共通の条件で認可する。
    const route = request.method === 'POST' ? POST_ROUTES.get(url.pathname) : null;
    if (!route || route.enabled && !route.enabled(env)) {
      return httpError(404, { stage: 'bad_request', code: 'not_found', message: 'Not Found', retryable: false }, requestId, cors);
    }
    if (route.search) cors['Cache-Control'] = 'no-store';
    if (!authorized) {
      if (route.search) log('auth', 'rejected (site-search)');
      else log('auth', route.reaction ? 'rejected (react)' : 'rejected', origin);
      return httpError(401, {
        stage: 'auth', code: 'unauthorized',
        message: route.reaction ? '許可されていない Origin です'
          : `許可されていない Origin です（許可: ${ALLOWED_ORIGINS.join(', ')}, localhost）。外部利用は x-api-key が必要です`,
        retryable: false,
      }, requestId, cors);
    }
    const context = { requestId, cors, log };
    return route.handle(request, env, ctx, context);
  },
};
