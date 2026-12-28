// Auth0 の Action（Triggers > password-reset-post-challenge）に貼るもの。Worker には含まれない。
// パスワードを決め終わった人を、tk.st の「新しいパスワードでサインインする」画面へ返す。
// 無くても、これまでどおり Login URI（#account=sign-in）へ戻る。そのときは、次にすることの案内が出ないだけ。
exports.onExecutePostChallenge = async (event, api) => {
  api.transaction.setResultUrl('https://tk.st/#account=new-password');
};
