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
// パスワードで、初めてのブラウザから入る人へ。心当たりが無い人には、パスワードを知られていることと、その直し方を伝える
// minutes は、使える時間。sure は、パスワードで入ったと確かに分かるとき。分からないとき（パスキーで入ったか、Auth0 の Action が外れている）は、知られているとは言わない
export const sendSignInCode = (env, to, code, { minutes, password: sure }) => send(env, to, `tk.st のサインインのコード: ${code}`,
  `${sure ? 'あなたのパスワードで、' : ''}初めてのブラウザから tk.st にサインインしようとしています。ご本人なら、このコードを入れてください。

${code}

${minutes}分以内に、サインインを始めた画面で入れてください。このコードは、だれにも教えないでください。

心当たりが無ければ、${sure ? 'だれかがあなたのパスワードを知っています。' : ''}このコードが無いと入れないので、まだ入られてはいません。${sure ? '' : 'パスワードを使っている方は、'}https://tk.st/ のサインインの画面にある「アカウントにログインできませんか？」から、パスワードを決め直してください。サインインしたら、「アカウントの管理」で、覚えのないパスキーを外してください。

Your tk.st sign-in code is ${code}. It works for ${minutes} minutes. Do not share it. If this was not you, ${sure ? 'someone knows your password. T' : 't'}hey cannot sign in without this code. ${sure ? 'Choose' : 'If you use a password, choose'} a new password from the sign-in screen at https://tk.st/. Then open Manage account and remove any passkey you do not recognize.`);
// 前のアドレスへの知らせ。新しいアドレスは書かない（このアドレスを、もう本人が使っていないことがある）
// maybe は、変えたあとの返事が届かず、変わったかどうかを確かめられなかったとき
export const sendChanged = (env, to, maybe = false) => send(env, to, maybe ? 'tk.st のメールアドレスの変更について' : 'tk.st のメールアドレスが変わりました',
  `${maybe ? 'tk.st のアカウントのメールアドレスを、このアドレスから別のアドレスに変える手続きがありました。通信の都合で、変わっていないこともあります。' : 'tk.st のアカウントのメールアドレスが、このアドレスから別のアドレスに変わりました。'}

ご自分で変えた場合は、何もしなくて大丈夫です。
心当たりが無い場合は、https://tk.st/contact/ からすぐにご連絡ください。

${maybe ? 'Someone asked to change the email address on your tk.st account from this one. It may not have changed.' : 'The email address on your tk.st account was changed from this one.'} If this was not you, contact us at https://tk.st/contact/ right away.`);
