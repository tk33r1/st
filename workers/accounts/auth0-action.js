// Auth0 の Action（Triggers > post-login）に貼るもの。Worker には含まれない。
// 何で入ったか（passkey か pwd）を、ID トークンの https://tk.st/via に入れる。Auth0 の標準の印には無い。
// 1回のセッションで複数の方法を使っていることがあるので、対象の方法のうちいちばん新しいものだけを渡す。
exports.onExecutePostLogin = async (event, api) => {
  const [last] = [...event.authentication?.methods ?? []]
    .filter(({ name }) => name === 'passkey' || name === 'pwd')
    .sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
  if (last) api.idToken.setCustomClaim('https://tk.st/via', last.name);
};
