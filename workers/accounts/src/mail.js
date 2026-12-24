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
// 前のアドレスへの知らせ。新しいアドレスは書かない（このアドレスを、もう本人が使っていないことがある）
export const sendChanged = (env, to) => send(env, to, 'tk.st のメールアドレスが変わりました',
  `tk.st のアカウントのメールアドレスが、このアドレスから別のアドレスに変わりました。

ご自分で変えた場合は、何もしなくて大丈夫です。
心当たりが無い場合は、https://tk.st/contact/ からすぐにご連絡ください。

The email address on your tk.st account was changed from this one. If this was not you, contact us at https://tk.st/contact/ right away.`);
