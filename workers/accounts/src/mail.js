// 本人へのメール。Resend で送る（鍵は RESEND_API_KEY。無ければ、メールアドレスの変更を受け付けない）
const FROM = 'tk.st <no-reply@tk.st>';
async function send(env, to, subject, text) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ from: FROM, to: [to], subject, text }),
  });
  if (!response.ok) throw new Error('mail_' + response.status);
}
export const sendCode = (env, to, code) => send(env, to, `tk.st の確認コード: ${code}`,
  `tk.st のアカウントのメールアドレスを、このアドレスに変えるための確認コードです。

${code}

10分以内に、tk.st の画面で入れてください。このコードは、だれにも教えないでください。
心当たりが無ければ、このメールは無視してください。何も変わりません。

Your tk.st confirmation code is ${code}. It works for 10 minutes. Do not share it. If you did not ask for this, ignore this email.`);
// パスワードで入る人へ。心当たりが無い人には、パスワードを知られていることと、その直し方を伝える
// minutes は、使える時間。sure は、パスワードで入ったと確かに分かるとき。分からないとき（パスキーで入ったか、Auth0 の Action が外れている）は、知られているとは言わない
export const sendSignInCode = (env, to, code, { minutes, password: sure }) => send(env, to, `tk.st のサインインのコード: ${code}`,
  `${sure ? 'あなたのパスワードで、' : ''}tk.st にサインインしようとしています。ご本人なら、このコードを入れてください。

${code}

${minutes}分以内に、サインインを始めた画面で入れてください。このコードは、だれにも教えないでください。

心当たりが無ければ、${sure ? 'だれかがあなたのパスワードを知っています。' : ''}このコードが無いと入れないので、まだ入られてはいません。${sure ? '' : 'パスワードを使っている方は、'}https://tk.st/ のサインインの画面にある「アカウントにサインインできませんか？」から、パスワードを決め直してください。サインインしたら、「アカウントの管理」で、覚えのないパスキーを外してください。

Your tk.st sign-in code is ${code}. It works for ${minutes} minutes. Do not share it. If this was not you, ${sure ? 'someone knows your password. T' : 't'}hey cannot sign in without this code. ${sure ? 'Choose' : 'If you use a password, choose'} a new password from the sign-in screen at https://tk.st/. Then open Manage account and remove any passkey you do not recognize.`);
// 本人確認で、未確認のパスキーが残っているか、確かめられなかった人へ。頼めるのは、サインインしたままの画面からだけなので、心当たりが無ければ、だれかがその画面を使っている
export const sendVerifyCode = (env, to, code, { minutes }) => send(env, to, `tk.st の本人確認のコード: ${code}`,
  `tk.st の「アカウントの管理」で、本人確認をしようとしています。ご本人なら、このコードを入れてください。

${code}

${minutes}分以内に、本人確認を始めた画面で入れてください。このコードは、だれにも教えないでください。

心当たりが無ければ、だれかが、あなたがサインインしたままの画面を使っています。このコードが無いと進めないので、まだ何も変わっていません。https://tk.st/ の「アカウントの管理」で、すべての端末からサインアウトし、覚えのないパスキーを外してください。パスワードを使っている方は、決め直してください。

Your tk.st verification code is ${code}. It works for ${minutes} minutes. Do not share it. It was requested for an identity check in Manage account. If this was not you, someone is using a screen where you are signed in. Nothing has changed yet. Open Manage account at https://tk.st/, sign out of all devices, and remove any passkey you do not recognize. If you use a password, choose a new one.`);
// 投げ銭に使ったアドレスが、本人のものかを確かめる。送るのは、そのアドレスの投げ銭が待っているときだけ
export const sendTipCode = (env, to, code) => send(env, to, `tk.st の確認コード: ${code}`,
  `Ko-fi の投げ銭にこのアドレスを使った方に、tk.st の実績を付けるための確認コードです。

${code}

10分以内に、tk.st の画面で入れてください。このコードは、だれにも教えないでください。
心当たりが無ければ、このメールは無視してください。何も変わりません。

Your tk.st confirmation code is ${code}. It adds an achievement for your Ko-fi tip to a tk.st account. It works for 10 minutes. Do not share it. If you did not ask for this, ignore this email.`);
// 前のアドレスへの知らせ。新しいアドレスは書かない（このアドレスを、もう本人が使っていないことがある）
// maybe は、変えたあとの返事が届かず、変わったかどうかを確かめられなかったとき
export const sendChanged = (env, to, maybe = false) => send(env, to, maybe ? 'tk.st のメールアドレスの変更について' : 'tk.st のメールアドレスが変わりました',
  `${maybe ? 'tk.st のアカウントのメールアドレスを、このアドレスから別のアドレスに変える手続きがありました。通信の都合で、変わっていないこともあります。' : 'tk.st のアカウントのメールアドレスが、このアドレスから別のアドレスに変わりました。'}

ご自分で変えた場合は、何もしなくて大丈夫です。
心当たりが無い場合は、https://tk.st/contact/ からすぐにご連絡ください。

${maybe ? 'Someone asked to change the email address on your tk.st account from this one. It may not have changed.' : 'The email address on your tk.st account was changed from this one.'} If this was not you, contact us at https://tk.st/contact/ right away.`);
// 認証アプリとリカバリーコードの知らせ。だれかが本人になりすましたときに気付けるように、変えたときと使ったときに送る。
// [件名, 本文, 心当たりが無いとき, 英語]
const reset = 'https://tk.st/ のサインインの画面にある「アカウントにサインインできませんか？」から、パスワードを決め直してください。', contact = 'https://tk.st/contact/ からすぐにご連絡ください。', manage = 'https://tk.st/ の「アカウントの管理」で';
const users = 'パスワードを使っている方は、'; // Google などだけの人にも届く
const METHODS = { google: ['Google', 'Google'], github: ['GitHub', 'GitHub'], line: ['LINE', 'LINE'], passkey: ['メールアドレス', 'Email'] };
const NOTICES = {
  added: ['認証アプリを登録しました', 'tk.st のアカウントに、認証アプリを登録しました。初めてのブラウザから、パスワードか、Google などの方法で入るときは、アプリに出るコードを入れてください。前に作ったリカバリーコードがあれば、もう使えません。', users + reset + 'そのうえで、' + contact, 'An authenticator app was added to your tk.st account. Any recovery codes you made before no longer work. If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  replaced: ['認証アプリを登録し直しました', 'tk.st のアカウントの認証アプリを、登録し直しました。前の登録とリカバリーコードは、もう使えません。', users + reset + 'そのうえで、' + contact, 'The authenticator app on your tk.st account was set up again. The old recovery codes no longer work. If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  removed: ['認証アプリを外しました', 'tk.st のアカウントから、認証アプリとリカバリーコードを外しました。パスワードで入るときは、メールのコードを入れてください。ほかの方法では、コードを聞きません。{code}', users + reset + 'そのうえで、' + contact, 'The authenticator app and recovery codes were removed from your tk.st account.{code} If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  codes: ['リカバリーコードを作り直しました', 'tk.st のアカウントのリカバリーコードを、新しく作り直しました。前のリカバリーコードは、もう使えません。', users + reset + 'そのうえで、' + contact, 'New recovery codes were made for your tk.st account. The old ones no longer work. If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  'codes-new': ['リカバリーコードを作りました', 'tk.st のアカウントのリカバリーコードを作りました。パスキーを使えないときに、パスワードと一緒に使えます。', users + reset + 'そのうえで、' + contact, 'Recovery codes were made for your tk.st account. They work together with your password when you cannot use your passkey. If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  'codes-blocked': ['リカバリーコードを止めました', 'まちがったコードが続けて100回入れられたため、tk.st のアカウントのリカバリーコードを使えなくしました。新しいコードは、次にパスキーで入ったときに出ます。認証アプリのある方は、「アカウントの管理」で作り直してください。', users + reset + 'Google などで入っている方は、そのアカウントも確かめてください。そのうえで、' + contact, 'We turned off the recovery codes on your tk.st account after 100 wrong entries in a row. You get a new one the next time you sign in with a passkey. If you use an authenticator app, make new codes in Manage account at https://tk.st/. If this was not you, choose a new password if you use one, check the account you sign in with (such as Google), and contact us at https://tk.st/contact/ right away.', '保存してある前のコードは、もう使えません。'],
  'codes-gone': ['リカバリーコードが使えなくなりました', 'パスキーを外す操作で、tk.st のアカウントの前のリカバリーコードは使えなくなりました。パスキーがあれば、新しいコードは、次にパスキーで入ったときに出ます。', users + reset + 'そのうえで、' + contact, 'The old recovery code on your tk.st account no longer works, because a passkey was being removed. If you have a passkey, you get a new code the next time you sign in with it. If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  recovery: ['リカバリーコードでサインインしました', 'tk.st のアカウントに、リカバリーコードを使ってサインインしました。使ったコードは、もう使えません。残りは{n}個です。\n認証アプリを使えなくなったときは、「アカウントの管理」で登録し直してください。そのときに、リカバリーコードをもう1つ使います。', users + reset + 'そのうえで、' + contact, 'Someone signed in to your tk.st account with a recovery code. {n} codes are left. If this was not you, choose a new password if you use one and contact us at https://tk.st/contact/ right away.'],
  'recovery-passkey': ['リカバリーコードでサインインしました', 'tk.st のアカウントに、パスキーの代わりに、パスワードとリカバリーコードを使ってサインインしました。使ったコードは、もう使えません。残りは{n}個です。\nサインインしたブラウザで、1時間以内に' + manage + '、使えなくなったパスキーを外し、新しいパスキーを作ってください。1時間を過ぎたときと、アプリでサインインしたときは、リカバリーコードで https://tk.st/ にもう一度サインインすると外せます。', reset + 'そのうえで、' + contact, 'Someone signed in to your tk.st account with your password and a recovery code instead of a passkey. {n} codes are left. If this was you, open Manage account at https://tk.st/ within 1 hour in the browser you signed in with, remove the passkey you can no longer use, and create a new one. After 1 hour, or if you signed in to the app, sign in at https://tk.st/ with a recovery code again first. If this was not you, choose a new password and contact us at https://tk.st/contact/ right away.'],
  'recovery-renewed': ['リカバリーコードでサインインしました', 'tk.st のアカウントに、パスキーの代わりに、パスワードとリカバリーコードを使ってサインインしました。使ったコードは、もう使えません。代わりに、新しいコードを1つ、サインインした画面に出しました。\nサインインしたブラウザで、1時間以内に' + manage + '、使えなくなったパスキーを外し、新しいパスキーを作ってください。1時間を過ぎたときと、アプリでサインインしたときは、リカバリーコードで https://tk.st/ にもう一度サインインすると外せます。', reset + 'そのうえで、' + contact, 'Someone signed in to your tk.st account with your password and a recovery code instead of a passkey. That code no longer works, and a new one was shown on the sign-in screen. If this was you, open Manage account at https://tk.st/ within 1 hour in the browser you signed in with, remove the passkey you can no longer use, and create a new one. After 1 hour, or if you signed in to the app, sign in at https://tk.st/ with a recovery code again first. If this was not you, choose a new password and contact us at https://tk.st/contact/ right away.'],
  'recovery-add': ['リカバリーコードが使われました', 'tk.st のアカウントで、サインインの方法を足すために、リカバリーコードが使われました。使ったコードは、もう使えません。残りは{n}個です。', manage + '、覚えのないサインインの方法を外し、リカバリーコードを作り直してください。できないときは、' + contact, 'A recovery code was used on your tk.st account to add a sign-in method. {n} codes are left. If this was not you, remove any method you do not recognize in Manage account at https://tk.st/ and make new recovery codes, or contact us at https://tk.st/contact/ right away.'],
  'recovery-verify': ['リカバリーコードが使われました', 'tk.st の「アカウントの管理」で、本人確認のために、リカバリーコードが使われました。使ったコードは、もう使えません。残りは{n}個です。', manage + '、すべての端末からサインアウトし、覚えのないパスキーを外して、リカバリーコードを作り直してください。できないときは、' + contact, 'A recovery code was used on your tk.st account to confirm your identity. {n} codes are left. If this was not you, sign out of all devices, remove any passkey you do not recognize in Manage account at https://tk.st/, and make new recovery codes, or contact us at https://tk.st/contact/ right away.'],
  tries: ['サインインのコードが続けて違いました', 'あなたのパスワードで、初めてのブラウザから tk.st にサインインしようとして、認証アプリかリカバリーコードのまちがいが続きました。サインインはしていません。', 'だれかがあなたのパスワードを知っています。' + reset, 'Someone entered your password but then several wrong codes. They did not get in. If this was not you, someone knows your password. Choose a new one from the sign-in screen at https://tk.st/.'],
  'tries-passkey': ['サインインのコードが続けて違いました', '初めてのブラウザから tk.st にサインインしようとして、認証アプリかリカバリーコードのまちがいが続きました。サインインはしていません。', users + reset + '「アカウントの管理」で、覚えのないパスキーがあれば外してください。', 'Someone tried to sign in to your tk.st account and entered several wrong codes. They did not get in. If this was not you, choose a new password and remove any passkey you do not recognize.'],
  'tries-verify': ['本人確認のコードが続けて違いました', 'tk.st の「アカウントの管理」の本人確認で、認証アプリかリカバリーコードのまちがいが続きました。何も変わっていません。', 'だれかが、あなたがサインインしたままの画面を使っています。' + manage + '、すべての端末からサインアウトし、覚えのないパスキーを外してください。' + users + reset, 'Someone entered several wrong codes while confirming their identity in Manage account on tk.st. Nothing was changed. If this was not you, someone is using a screen where you are signed in. Sign out of all devices, remove any passkey you do not recognize, and choose a new password if you use one.'],
  'tries-method': ['サインインのコードが続けて違いました', '{method} で、初めてのブラウザから tk.st にサインインしようとして、認証アプリかリカバリーコードのまちがいが続きました。サインインはしていません。', 'だれかが、その方法のアカウントに入れるようになっているかもしれません。そちらのパスワードなどを確かめてください。', 'Someone tried to sign in to your tk.st account with {english} and entered several wrong codes. They did not get in. If this was not you, check the security of that account.'],
  // ここから下は、サインインの方法の知らせ。{method} は、足したか外した方法
  'passkey-added': ['パスキーが追加されました', 'tk.st のアカウントに、パスキーが追加されました。', manage + '、覚えのないパスキーを外し、リカバリーコードがあれば作り直してください。パスワードを使っている方は、' + reset + '外せないときは、' + contact, 'A passkey was added to your tk.st account. If this was not you, remove it in Manage account at https://tk.st/, make a new recovery code if you have one, and choose a new password if you use one, or contact us at https://tk.st/contact/ right away.'],
  'passkey-removed': ['パスキーが外されました', 'tk.st のアカウントから、パスキーが外されました。{code}', contact, 'A passkey was removed from your tk.st account.{code} If this was not you, contact us at https://tk.st/contact/ right away.'],
  'method-added': ['サインインの方法が追加されました', 'tk.st のアカウントに、{method} でのサインインが追加されました。', manage + '、その方法を外してください。外せないときは、' + contact, '{english} was added as a way to sign in to your tk.st account. If this was not you, remove it in Manage account at https://tk.st/, or contact us at https://tk.st/contact/ right away.'],
  'method-removed': ['サインインの方法が外されました', 'tk.st のアカウントから、{method} でのサインインが外されました。', contact, '{english} was removed as a way to sign in to your tk.st account. If this was not you, contact us at https://tk.st/contact/ right away.'],
  password: ['新しいパスワードが設定されました', 'tk.st のアカウントに、新しいパスワードが設定されました。それまでにサインインしていた端末は、すべてサインアウトしました。', contact, 'A new password was set for your tk.st account, and every device that was signed in before was signed out. If this was not you, contact us at https://tk.st/contact/ right away.'],
};
// {code} は、パスキーか認証アプリを外したときの、リカバリーコードのこと。new は代わりの1つを見せたとき、old は前のものを消しただけのとき
const CODE_NOTES = { new: ['前のリカバリーコードは、もう使えません。代わりの新しいコードを、外した画面に出しました。', ' The old recovery codes no longer work, and a new one was shown on the screen.'], old: ['前のリカバリーコードは、もう使えません。', ' The old recovery code no longer works.'] };
export const sendNotice = (env, to, kind, { left, method, code } = {}) => {
  const [subject, body, stranger, english, calm = 'ご本人なら、何もしなくて大丈夫です。'] = NOTICES[kind], [name, inEnglish] = METHODS[method] || ['', ''], fill = value => value.replace('{n}', left).replace('{method}', name).replace('{english}', inEnglish), noted = (value, at) => fill(value).replace('{code}', CODE_NOTES[code]?.[at] || '');
  return send(env, to, 'tk.st の' + subject, `${noted(body, 0)}

${calm}
心当たりが無い場合は、${stranger}

${noted(english, 1)}`);
};
