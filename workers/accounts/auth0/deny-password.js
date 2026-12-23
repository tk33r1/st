/**
 * Auth0 の Post-Login Action。パスワードでのサインインを断り、パスキーと Google だけを通す。
 *
 * パスキーはデータベース接続の機能で、その接続からパスワードを外せない（2026-12 時点）。入力欄は画面に残るので、ここで断る。
 * Auth0 の管理画面（Actions → Library → Build Custom）に貼り、Triggers の post-login に置く。Worker では動かない。
 */
exports.onExecutePostLogin = async (event, api) => {
  if (event.connection.strategy !== 'auth0') return;
  const methods = (event.authentication?.methods || []).map(method => method.name);
  if (!methods.includes('passkey')) api.access.deny('Use a passkey or Google.');
};
