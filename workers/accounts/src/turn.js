// ブラウザのサインインの Cookie の、1日1回の入れ替え。I/O は持たない。
//
// Cookie の値は43文字の2つをつないだもの。前半は変わらず、どのサインインかを表す（web_sessions の鍵。CSRF の値もここから作るので、開いたままのタブは止まらない）。
// 後半が入れ替わる。サーバーには hash だけを置く。
//   cur     いま使っている値       at     最後に新しい値を渡した時刻（0 は、次の機会にすぐ渡す）
//   next    渡したが、まだ使われていない値   nextAt 渡した時刻
//   prev    1つ前の値（か、渡し直す前の値）  until  それを通す時刻まで
// 新しい値は、渡しただけでは切り替えず、渡して1分たってから使われたところで切り替える。それまでは、前の値も新しい値も通す。
// 返事が届かなかった人や、新しい値をディスクに書く前にブラウザが落ちた人は、前の値で戻ってくる。その人を締め出さない（Chrome が Cookie をディスクに書くのは30秒ごと）。
// 切り替えたあとに前の値が使われたら、同じ Cookie が2か所にある。どちらが本人か分からないので、サインインごと終わらせる
// （Auth0 の Refresh Token Rotation の再利用の検知、OWASP の Renewal Timeout と同じ考え方）。
const DAY = 86_400_000;
export const STABLE = 43, TURN_EVERY = DAY;
// 切り替えるまで待つ間。切り替える前に出た通信が遅れて届くのを待つ間と、渡し直すまでの間にも使う（同時に届いた通信に別々の値を渡すと、どちらがブラウザに残るか分からない）
export const GRACE = 60_000;

// 後半が無い43文字だけの値は、入れ替えを始める前（2026-12-28 より前）からのもの。次の通信で、後半の付いた値になる
export const partsOf = value => value && (value.length === STABLE || value.length === STABLE * 2) ? [value.slice(0, STABLE), value.slice(STABLE)] : [null, ''];

// given は、届いた後半の hash（無ければ ''）。通すか（ok）と、書き換えるなら新しい状態
export function judge(state, given, now) {
  if (given === (state.cur || '')) return { ok: true };
  if (state.next && given === state.next) {
    const { next, nextAt, ...rest } = state;
    return now - nextAt < GRACE ? { ok: true } : { ok: true, state: { ...rest, cur: next, prev: state.cur || '', until: nextAt + 2 * GRACE } };
  }
  return { ok: state.prev === given && now < state.until };
}
// 新しい値を渡すか。1日たったときと、渡した値がまだ使われていないとき。渡したばかりのときと、前の値をまだ通しているとき（続けて替えると、遅れて届いた通信が2つ前の値になり、終わらせてしまう）は、待つ
export const turnDue = (state, now) => (!!state.next || now - (state.at || 0) >= TURN_EVERY) && !(state.next && now - state.nextAt < GRACE) && now >= (state.until || 0);
// 新しい値を渡したあとの状態。next は、その hash。前に渡した値が使われていなければ替えるが、その返事が遅れて届き、使われることがあるので、少しの間は通す
// （渡すのは until を過ぎてからなので、prev に置いていた値は、もう期限が切れている）
export const issue = (state, next, now) => ({ ...state, ...(state.next ? { prev: state.next, until: now + GRACE } : {}), at: now, next, nextAt: now });
