// パスキーを作るページ（PASSKEY_ORIGIN）。「アカウントの管理」の「パスキーを追加」で、本人確認が済んだ人が来る。
// パスキーは auth.tk.st のものなので、作れるのは auth.tk.st か、その下のホストのページだけ（WebAuthn の RP ID の決まり）。auth.tk.st は Auth0 が使うので、その下に置く。
// ページは値を何も持たない。作るための値と登録は、tk.st の API を、同じサイトなので届く Cookie で呼ぶ。Auth0 の画面の続きなので、色と形は code-page.js と同じ。
// 保存先は、アイコンと名前と短い説明の行で選ぶ。Microsoft の「サインイン方法の追加」と、「アカウントの管理」の行と同じ形（https://learn.microsoft.com/en-us/entra/identity/authentication/how-to-register-passkey）。
// 分け方は Google と同じで、このデバイスと、別のデバイスの2つ（https://support.google.com/accounts/answer/13548313）
import { shell } from './code-page.js';
import { randomToken } from './util.js';

// 知らせ。[英語, 日本語]。end のものは、ここではやり直せない
const NOTES = {
  exists: ['You already have a passkey there. Choose another place.', 'その保存先には、もうパスキーがあります。別の保存先を選んでください。'],
  canceled: ['No passkey was created. It was canceled or took too long. Choose again.', 'パスキーは作成されませんでした。取りやめたか、時間が切れました。もう一度選んでください。'],
  not_added: ['The passkey could not be registered. If it was saved on your device, it won’t work until you try again.', '登録できませんでした。端末に保存されたパスキーは、このままでは使えません。もう一度選んでください。'],
  busy: ['Something went wrong. Choose again.', 'うまくいきませんでした。もう一度選んでください。'],
  offline: ['Could not connect. Check your connection and choose again.', '通信できませんでした。接続を確かめて、もう一度選んでください。'],
};
const ENDS = {
  expired: ['Time is up. Start again from Manage account.', '時間が切れました。「アカウントの管理」から、もう一度始めてください。'],
  unavailable: ['Passkeys can’t be added right now. Try again later.', 'いまは追加できません。時間をおいてお試しください。'],
  too_many_writes: ['No more tries today. Try again tomorrow.', '今日はもう試せません。明日お試しください。'],
  too_many_passkeys: ['You already have 20 passkeys. Remove one first.', 'パスキーは20個までです。先に、使わないものを外してください。'],
  not_sure: ['We could not check whether it was added. See the list in Manage account.', '追加できたか確かめられませんでした。「アカウントの管理」の一覧で確かめてください。'],
  unsupported: ['This browser can’t create passkeys. Try another browser or device.', 'このブラウザではパスキーを作れません。別のブラウザか端末でお試しください。'],
};
// ブラウザの中で動く部分。words は知らせの文、home は tk.st。
// 文字列で書く。関数で書いて埋め込むと、wrangler がまとめるときに、ブラウザに無い補助（__name）を足し、ページが動かなくなる
const RUN = String.raw`function (words, ends, home) {
  const api = home + '/user/api/passkey/new', buttons = [...document.querySelectorAll('button')], note = document.querySelector('.note'), lead = document.querySelector('.lead'), over = document.querySelector('.over');
  const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), letter => letter.charCodeAt(0));
  const text = buffer => btoa(Array.from(new Uint8Array(buffer), byte => String.fromCharCode(byte)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  let busy = false, kept = null;
  const wait = on => { busy = on; for (const button of buttons) button.setAttribute('aria-disabled', String(on)); };
  const tell = name => { note.textContent = ''; note.hidden = !name; if (name) note.textContent = words[name]; };
  const end = name => { for (const element of [note, document.querySelector('.rows'), document.querySelector('.quit')]) element.hidden = true; lead.setAttribute('role', 'alert'); lead.textContent = ends[name] || ends.unavailable; over.hidden = false; over.focus(); };
  const call = async (path, body) => {
    const response = await fetch(api + path, { method: 'POST', credentials: 'include', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { told: String(data.error) });
    return data;
  };
  const failed = error => {
    const code = error.told; // サーバーが言った理由だけを見る（時間切れなどの例外も、数字の code を持っている）
    if (['confirm_required', 'signed_out'].includes(code)) return end('expired');
    if (code && !(code in words)) return end(code);
    tell(code || 'offline');
  };
  async function create(other) {
    if (busy) return;
    wait(true); tell('');
    try {
      let given = kept && Date.now() - kept.at < 30000 ? kept : null;
      kept = null;
      if (!given) {
        const { options, made } = await call('', {});
        if (made) return location.replace(api + '/done');
        given = { options, at: Date.now() };
      }
      const { options } = given, asked = Date.now();
      let made;
      try {
        made = await navigator.credentials.create({ publicKey: {
          ...options, timeout: 55000 - (asked - given.at), // Auth0 の値は60秒で切れる。切れたあとに、使えないパスキーを保存させない
          challenge: bytes(options.challenge), user: { ...options.user, id: bytes(options.user.id) },
          excludeCredentials: options.excludeCredentials.map(one => ({ ...one, id: bytes(one.id) })),
          // 別のデバイスは、この端末の外だけを出す（スマートフォンの QR コードと、セキュリティキー）
          authenticatorSelection: { ...options.authenticatorSelection, ...other && { authenticatorAttachment: 'cross-platform' } },
        } });
      } catch (error) {
        if (error.name === 'InvalidStateError') return tell('exists');
        if (['SecurityError', 'NotSupportedError'].includes(error.name)) return end('unavailable');
        // 値を待つ間に、押したことが忘れられて断られたとき（Safari）。次に押したら、待たずに出す
        if (Date.now() - asked < 1000) kept = given;
        return tell('canceled');
      }
      if (!made) return tell('canceled');
      try {
        await call('/verify', { transports: made.response.getTransports?.() || [], credential: { id: made.id, rawId: text(made.rawId), authenticatorAttachment: made.authenticatorAttachment || undefined,
          response: { clientDataJSON: text(made.response.clientDataJSON), attestationObject: text(made.response.attestationObject) } } });
      } catch (error) {
        // 登録できなかったものは、端末の一覧から消してもらう（対応する保存先だけ）
        if (error.told && !['not_sure', 'internal'].includes(error.told)) await PublicKeyCredential.signalUnknownCredential?.({ rpId: options.rp.id, credentialId: made.id }).catch(() => {});
        if (error.told && error.told !== 'internal') throw error;
        return end('not_sure'); // 返事だけが届かなかった
      }
      leaving = true;
      location.replace(api + '/done');
    } catch (error) { failed(error); } finally { if (!leaving) wait(false); }
  }
  let leaving = false;
  if (!window.PublicKeyCredential || !navigator.credentials?.create) return end('unsupported');
  buttons[0].addEventListener('click', () => create(false));
  buttons[1].addEventListener('click', () => create(true));
  addEventListener('pageshow', event => { if (event.persisted) { leaving = false; wait(false); } });
}`;
const pick = (table, ja) => Object.fromEntries(Object.entries(table).map(([name, words]) => [name, words[ja ? 1 : 0]]));
const row = (icon, name, about) => `<button type="button"><svg aria-hidden="true" viewBox="0 0 24 24">${icon}</svg><span><b>${name}</b><small>${about}</small></span><svg class="go" aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg></button>`;
// このデバイスのどこに入るか（パスワードマネージャーの名前など）は、ブラウザが作り終わるまで教えない。推測では書かず、名前の出るブラウザの画面で見てもらう
const HERE = '<path d="M20 8V6.5A1.5 1.5 0 0 0 18.5 5h-13A1.5 1.5 0 0 0 4 6.5V16M2 19h10"/><rect x="15" y="11" width="6.5" height="10" rx="1.5"/>', KEY = '<rect x="8" y="2" width="8" height="5" rx="1"/><rect x="6" y="7" width="12" height="15" rx="2.5"/><circle cx="12" cy="14.5" r="2.5"/>';
export function passkeyPage(headers, { ja, home }) {
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, exit = home + '/user/api/passkey/new/done';
  const response = shell(headers, { ja, nonce, title: tr('Add a passkey', 'パスキーを追加'), calls: home, script: `(${RUN})(${JSON.stringify(pick(NOTES, ja))}, ${JSON.stringify(pick(ENDS, ja))}, ${JSON.stringify(home)});`, body: `
<p class="lead">${tr('Choose where to save it.', '保存先を選んでください。')}</p>
<p class="note bad" role="alert" hidden></p>
<div class="rows">
${row(HERE, tr('This device', 'このデバイス'), tr('The next screen shows where it’s saved', '保存先は次の画面で確認'))}
${row(KEY, tr('Another device', '別のデバイス'), tr('YubiKey, phone, and more', 'YubiKey、スマートフォンなど'))}
</div>
<a class="button over" href="${exit}" hidden>${tr('Back to Manage account', 'アカウントの管理に戻る')}</a>
<p class="quit"><a href="${exit}">${tr('Cancel', 'キャンセル')}</a></p>` });
  response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  return response;
}
