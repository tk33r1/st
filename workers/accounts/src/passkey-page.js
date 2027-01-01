// パスキーを作るページ（PASSKEY_ORIGIN）。「アカウントの管理」の「パスキーを追加」で、本人確認が済んだ人が来る。
// パスキーは auth.tk.st のものなので、作れるのは auth.tk.st か、その下のホストのページだけ（WebAuthn の RP ID の決まり）。auth.tk.st は Auth0 が使うので、その下に置く。
// ページは値を何も持たない。作るための値と登録は、tk.st の API を、同じサイトなので届く Cookie で呼ぶ。配色と形は code-page.js と共通化し、許可済みの表示設定だけを受け取る。
// 開いたら、すぐにブラウザの画面を出す。その間、このページのカードは隠す（端末の画面と2つ重なって見えないように）。保存先はブラウザの画面で1回だけ選ぶので、ページでは聞かない。ボタンは、取りやめたときと、自動では出せないブラウザのため。
// 作れる場所は絞らない（authenticatorAttachment を付けない）。YubiKey は、ブラウザの「別の方法で保存」「その他のオプション」から選べる（設計書「2つ目のパスキーを作るページ」）
import { FIXED_ACCENTS, FIXED_THEMES, shell } from './code-page.js';
import { randomToken } from './util.js';

// 知らせ。[英語, 日本語]。end のものは、ここではやり直せない
const NOTES = {
  opening: ['Getting ready…', '準備しています…'], // 通信が遅く、ブラウザの画面をまだ出せないとき
  saving: ['Saving your passkey…', 'パスキーを登録しています…'], // 端末で作ったあと、登録が終わって戻るまで。ボタンの代わりに出す
  stopped: ['No passkey was added yet.', 'パスキーは、まだ追加されていません。'], // 取りやめたか、時間が切れた。ボタンの上に出す
  exists: ['You already have a passkey there. Choose another place.', 'その保存先には、もうパスキーがあります。別の保存先を選んでください。'],
  not_added: ['The passkey could not be registered. Try again.', '登録できませんでした。もう一度お試しください。'],
  late: ['It took over a minute, so the passkey could not be registered. Try again.', '1分を超えたため、登録できませんでした。もう一度お試しください。'],
  busy: ['Something went wrong. Try again.', 'うまくいきませんでした。もう一度お試しください。'],
  offline: ['Could not connect. Try again.', '通信できませんでした。もう一度お試しください。'],
};
const ENDS = {
  expired: ['Time is up. Start again.', '時間が切れました。もう一度始めてください。'],
  unavailable: ['Passkeys can’t be added right now. Try again later.', 'いまは追加できません。時間をおいてお試しください。'],
  too_many_writes: ['No more tries today. Try again tomorrow.', '今日はもう試せません。明日お試しください。'],
  too_many_passkeys: ['You already have 20 passkeys. Remove one first.', 'パスキーは20個までです。先に、使わないものを外してください。'],
  not_sure: ['We could not check whether it was added. See your passkey list.', '追加できたか分かりません。パスキーの一覧で確かめてください。'],
  unsupported: ['This browser can’t create passkeys. Try another browser.', 'このブラウザではパスキーを作れません。別のブラウザでお試しください。'],
};
// ブラウザの中で動く部分。words は知らせの文、home は tk.st。
// 文字列で書く。関数で書いて埋め込むと、wrangler がまとめるときに、ブラウザに無い補助（__name）を足し、ページが動かなくなる
const RUN = String.raw`function (words, ends, home, exit) {
  const api = home + '/user/api/passkey/new', button = document.querySelector('button'), note = document.querySelector('.note'), lead = document.querySelector('.lead'), quit = document.querySelector('.quit'), over = document.querySelector('.over'), card = document.querySelector('main');
  const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), letter => letter.charCodeAt(0));
  const text = buffer => btoa(Array.from(new Uint8Array(buffer), byte => String.fromCharCode(byte)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  let busy = false, kept = null, other = false, leaving = false;
  const wait = on => { busy = on; button.setAttribute('aria-disabled', String(on)); };
  const say = name => { button.hidden = ['opening', 'saving'].includes(name); lead.hidden = !name; lead.textContent = name ? words[name] : ''; };
  const tell = (name, reason) => { note.textContent = ''; note.hidden = !name; if (name) note.textContent = words[name] + (reason ? ' (' + reason + ')' : ''); };
  const end = name => { card.hidden = false; for (const element of [note, button, quit]) element.hidden = true; lead.hidden = false; lead.setAttribute('role', 'alert'); lead.textContent = ends[name] || ends.unavailable; over.hidden = false; over.focus(); };
  const call = async (path, body) => {
    const response = await fetch(api + path, { method: 'POST', credentials: 'include', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { told: String(data.error), reason: data.reason });
    return data;
  };
  const failed = error => {
    const code = error.told; // サーバーが言った理由だけを見る（時間切れなどの例外も、数字の code を持っている）
    if (['confirm_required', 'signed_out'].includes(code)) return end('expired');
    if (code && !(code in words)) return end(code);
    say(''); card.hidden = false;
    tell(code || 'offline', error.reason);
  };
  // first は、開いてすぐの1回。途中の記録がもう無ければ（戻るで開き直したなど）、知らせずに「アカウントの管理」へ戻す
  async function create(first) {
    if (busy) return;
    wait(true); tell(''); say('');
    card.hidden = !!first;
    const opening = first, slow = first && setTimeout(() => { say('opening'); card.hidden = false; }, 3000);
    try {
      let given = kept && Date.now() - kept.at < 30000 ? kept : null;
      const again = !!given;
      kept = null;
      if (!given) {
        const { options, made } = await call('', {});
        if (made) { leaving = true; return location.replace(exit); }
        given = { options, at: Date.now() };
      }
      const { options } = given, asked = Date.now();
      first = false; // ここから先の失敗は、黙って戻さずに知らせる
      let made;
      clearTimeout(slow);
      if (opening) { say(''); card.hidden = true; }
      try {
        made = await navigator.credentials.create({ publicKey: {
          ...options, timeout: 55000 - (asked - given.at), // Auth0 の値は60秒で切れる。切れたあとに、使えないパスキーを保存させない
          challenge: bytes(options.challenge), user: { ...options.user, id: bytes(options.user.id) },
          excludeCredentials: options.excludeCredentials.map(one => ({ ...one, id: bytes(one.id) })),
          // もうある保存先を選んで断られたら、次はこの端末の外だけを出す（セキュリティキーと、スマートフォンの QR コード）。同じ保存先が先に出て、また断られるのを避ける。前からあるのがセキュリティキーだけなら、断ったのもそれなので、この端末も出す
          authenticatorSelection: { ...options.authenticatorSelection, ...other && { authenticatorAttachment: 'cross-platform' } },
        } });
      } catch (error) {
        card.hidden = false;
        if (error.name === 'InvalidStateError') { other = !other && options.excludeCredentials.some(one => !one.transports?.length || one.transports.includes('internal')); return tell('exists'); }
        if (['SecurityError', 'NotSupportedError'].includes(error.name)) return end('unavailable');
        other = false; // 次は、また全部から選べる
        // 押していないか、値を待つ間に押したことが忘れられて、断られたとき（iOS 17.3 までの Safari）。次に押したら、待たずに出す
        const refused = Date.now() - asked < 1000;
        if (refused && again) { tell('busy'); return; }
        if (refused) kept = given;
        if (!refused || !opening) say('stopped'); // 開いてすぐ断られたときは、本人は取りやめていない
        return; // 取りやめたか、時間が切れた。ボタンで、もう一度出せる
      }
      if (!made) return;
      quit.hidden = true; // 登録の途中でやめると、端末とアカウントの片方にだけ残る
      card.hidden = false; say('saving'); // ボタンが残っていると、作れずに戻ったように見える
      try {
        await call('/verify', { transports: made.response.getTransports?.() || [], credential: { id: made.id, rawId: text(made.rawId), authenticatorAttachment: made.authenticatorAttachment || undefined,
          response: { clientDataJSON: text(made.response.clientDataJSON), attestationObject: text(made.response.attestationObject) } } });
      } catch (error) {
        // 登録できなかったものは、端末の一覧から消してもらう（対応する保存先だけ）
        if (error.told && !['not_sure', 'internal'].includes(error.told)) await PublicKeyCredential.signalUnknownCredential?.({ rpId: options.rp.id, credentialId: made.id }).catch(() => {});
        if (error.told === 'not_added' && Date.now() - given.at > 60000) error.told = 'late'; // Auth0 の値は60秒で切れる。時間切れを守らない端末がある
        if (error.told && error.told !== 'internal') { say(''); throw error; }
        return end('not_sure'); // 返事だけが届かなかった
      }
      leaving = true;
      location.replace(exit);
    } catch (error) { if (first && error.told === 'confirm_required') { leaving = true; location.replace(exit); } else failed(error); } finally { clearTimeout(slow); if (!leaving) { card.hidden = false; wait(false); if (over.hidden) quit.hidden = false; } }
  }
  if (!window.PublicKeyCredential || !navigator.credentials?.create) return end('unsupported');
  button.addEventListener('click', () => create());
  addEventListener('pageshow', event => { if (event.persisted) { if (leaving) say(''); card.hidden = leaving = quit.hidden = false; wait(false); } });
  create(true);
}`;
const pick = (table, ja) => Object.fromEntries(Object.entries(table).map(([name, words]) => [name, words[ja ? 1 : 0]]));
export function passkeyPage(headers, { ja, home, panel = false, theme = '', accent = '' }) {
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, exit = home + '/user/api/passkey/new/done' + (panel ? '?panel=1' : '');
  const safeTheme = Object.hasOwn(FIXED_THEMES, theme) ? FIXED_THEMES[theme] : '';
  const safeAccent = Object.hasOwn(FIXED_ACCENTS, accent) ? FIXED_ACCENTS[accent] : 'green';
  return shell(headers, { ja, nonce, title: tr('Add a passkey', 'パスキーを追加'), calls: home, fixed: { theme: safeTheme, accent: safeAccent }, script: `(${RUN})(${JSON.stringify(pick(NOTES, ja))}, ${JSON.stringify(pick(ENDS, ja))}, ${JSON.stringify(home)}, ${JSON.stringify(exit)});`, body: `
<p class="lead" role="status" hidden></p>
<p class="note bad" role="alert" hidden></p>
<button type="button" aria-disabled="true">${tr('Create a passkey', 'パスキーを作成')}</button>
<a class="button over" href="${exit}" hidden>${tr('Back to Manage account', 'アカウントの管理に戻る')}</a>
<p class="quit"><a href="${exit}">${tr('Cancel', 'キャンセル')}</a></p>` });
}
