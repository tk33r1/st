// プロンプトへの絵文字（統合人格の札）と、利用者が吹き出しに付けるリアクションの検査。I/O を持たず、PROMPT_REACTION だけを使う。
// 呼び出し（fetchPromptReaction）と送出（send('prompt_reaction')）は src/index.js に置く（画面との契約の検査が送出の位置を読む）。
import { PROMPT_REACTION } from './personas.js';

// プロンプトへの絵文字の照合（統合の印と、Webの回答の後の別の呼び出しで共通）。一覧の絵文字を U+FE0F の有無を問わずに受け付ける。
// prefix なら先頭の1文字（書記素）だけを見て、肌の色を外して照合する（後ろの余計な文字は無視）。
// 書記素で切るので、一覧に無い合成絵文字（❤️‍🩹・😮‍💨 など）を、頭が同じ一覧の絵文字（❤️・😮）に化けさせない。一覧に無ければ null
const VS16 = String.fromCodePoint(0xFE0F);
const SKIN_TONES = new RegExp(`[${String.fromCodePoint(0x1F3FB)}-${String.fromCodePoint(0x1F3FF)}]`, 'gu');
const reactionGraphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// 一覧の外の絵文字（open）：絵文字の部品だけでできた書記素1つで、絵文字の本体（国旗の文字・キーキャップの囲みを含む）を持つもの。
// 画面の agentEmojiValid と同じく、キーキャップ（1️⃣ など。U+20E3）も受け付ける
const OPEN_EMOJI_CHARS = /^[\p{Extended_Pictographic}\p{Emoji_Component}]+$/u;
const OPEN_EMOJI_BASE = new RegExp(`[\\p{Extended_Pictographic}\\p{Regional_Indicator}${String.fromCodePoint(0x20E3)}]`, 'u');
// 肌の色を外した形にする（統合人格の札は黄色の親でそろえる）。肌の色が2つ以上の組（🫱🏻‍🫲🏼 など）は、外すと標準に無い列になるのでそのまま残す。
// 肌の色で絵文字の表示になっていた文字（✌🏻 → ✌ など）は、外すと文字の表示に戻るので U+FE0F を補う
function withoutSkinTone(v) {
  if ((v.match(SKIN_TONES) || []).length !== 1) return v;
  const [first = '', ...rest] = [...v.replace(SKIN_TONES, '')];
  return first + (/\p{Emoji_Presentation}/u.test(first) || rest[0] === VS16 ? '' : VS16) + rest.join('');
}
// 利用者が吹き出しに付けるリアクション（/magi2/react）。画面の agentEmojiValid と同じく、絵文字の部品だけでできた
// 64文字以内の書記素1つで、絵文字の本体か肌の色を持つもの。肌の色はそのまま残す（利用者が選んだ形で保存する）
const USER_REACTION_BASE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3\u{1F3FB}-\u{1F3FF}]/u;
export function userReaction(value) {
  const v = typeof value === 'string' ? value : '';
  return v && v.length <= 64 && OPEN_EMOJI_CHARS.test(v) && USER_REACTION_BASE.test(v)
    && [...reactionGraphemes.segment(v)].length === 1 ? v : '';
}
export function pickReaction(value, prefix = false, open = false) {
  let v = String(value).trim();
  if (prefix) v = [...reactionGraphemes.segment(v)][0]?.segment || '';
  // 一覧の絵文字は肌の色を持たないので、印の中・別の呼び出しのどちらでも肌の色を外して照合する
  const bare = v.replace(SKIN_TONES, '');
  const listed = PROMPT_REACTION.emojis.find(e => bare === e || bare === e.replaceAll(VS16, ''));
  if (listed || !open) return listed || null;
  v = withoutSkinTone(v);
  return v.length <= PROMPT_REACTION.open_max_chars && OPEN_EMOJI_CHARS.test(v) && OPEN_EMOJI_BASE.test(v)
    && [...reactionGraphemes.segment(v)].length === 1 ? v : null;
}
// 指示の後ろに、選べる絵文字の一覧を付ける。一覧の外も描ける画面（open）には一覧を付けず、open の指示を使う
export const reactionText = (open, key) => open ? PROMPT_REACTION[`open_${key}`] : `${PROMPT_REACTION[key]}\n一覧: ${PROMPT_REACTION.emojis.join(' ')}`;

// 統合の答えの1行目に書かせた絵文字の印（PROMPT_REACTION.marker、例: [REACTION:👍]）を本文から切り取る。
// 先頭が印でなければすぐに素通しし（答えの表示を遅らせない）、印なら閉じ括弧まで待って、一覧にある絵文字だけを onReaction へ渡す。
// 印の後の空行も落とす。閉じない印の行は捨て、印のまま長すぎる行（marker_max_chars）は印ではないとして素通しする。
export function reactionSplitter(onReaction, open = false) {
  const { marker, marker_max_chars: max } = PROMPT_REACTION;
  let buf = '', state = 'head'; // head（印を待つ）→ lead（印の後の空白を落とす）→ body（素通し）
  const lead = s => { const t = s.replace(/^\s+/, ''); if (t) state = 'body'; return t; };
  const head = final => {
    const s = buf.replace(/^\s+/, '');
    if (!(s.length < marker.length ? marker.startsWith(s) : s.startsWith(marker))) { state = 'body'; return buf; }
    const close = s.indexOf(']'), nl = s.indexOf('\n');
    const end = close >= 0 && (nl < 0 || close < nl) ? close : nl;
    if (end < 0) {
      if (!final && s.length < max) return '';
      state = 'body'; return final && s.startsWith(marker) ? '' : buf;
    }
    if (end === close) { const emoji = pickReaction(s.slice(marker.length, close), false, open); if (emoji) onReaction(emoji); }
    state = 'lead';
    return lead(s.slice(end + 1));
  };
  return {
    feed(delta) { if (state === 'body') return delta; if (state === 'lead') return lead(delta); buf += delta; return head(false); },
    end() { return state === 'head' ? head(true) : ''; },
  };
}

// system の最後（履歴・今回の発言の直前）に指示を1つ足す
export function withSystemRule(messages, content) {
  const at = messages.findIndex(m => m.role !== 'system'), rule = { role: 'system', content };
  return at < 0 ? [...messages, rule] : [...messages.slice(0, at), rule, ...messages.slice(at)];
}
// 統合に絵文字の印を書かせる指示
export const withReactionRule = (messages, open = false) => withSystemRule(messages, reactionText(open, 'answer_rule'));
