# tk-st-accounts

tk.st のアカウント。サインイン（Auth0）、セッション、MAGI の会話と設定の同期を受け持つ。設計と決めた理由は [ログイン設計書](ログイン設計書.md)。

- 画面: トップページ（`index.html`）の左下、歯車の上の「アカウント」。`ACCOUNT_SYNC` の区画が同期の混ぜ方を決める
- API: `tk.st/user/*`（一覧は `src/index.js` の冒頭）
- DB: D1 `tk-st-accounts-db`

## 止め方

| 止めるもの | 操作 |
| --- | --- |
| ボタン | `index.html` の `ACCOUNT_PUBLIC` を `false` にする |
| 新しいサインイン | `wrangler.toml` の `LOGIN_ENABLED` を `"false"` にして出し直す。サインイン済みの人の同期・サインアウト・データの削除は続く |

`ACCOUNT_PUBLIC` が `false` の間も、tk.st を開いたブラウザのコンソールで `localStorage.setItem('tk.account.preview', '1')` を実行して読み込み直すと、そのブラウザにだけボタンが出る。

## 初回の準備

鍵はすべて本人が入れる。コマンドは `workers/` で実行する。

1. Auth0: アプリ（一般的な Web アプリ）の Allowed Callback URLs に `https://tk.st/user/api/callback` を入れる
2. Auth0: Google の接続に、自分の Google Cloud の OAuth クライアントを設定する。リダイレクト URI は `https://st-prod.jp.auth0.com/login/callback`（Auth0 の共用キーは試験用なので使わない）
3. Auth0: データベース接続のパスキーを有効にし、`auth0/deny-password.js` を Post-Login の Action に置く。ほかの接続はこのアプリで切る
4. D1 を作り、出力の `database_id` を `wrangler.toml` に貼る
   ```bash
   npx wrangler d1 create tk-st-accounts-db
   npx wrangler d1 execute tk-st-accounts-db --remote --config accounts/wrangler.toml --file accounts/schema.sql
   ```
5. 鍵を入れる（値は画面に出さず、貼り付ける）
   ```bash
   npx wrangler secret put AUTH0_CLIENT_SECRET --config accounts/wrangler.toml
   npx wrangler secret put IP_SALT --config accounts/wrangler.toml
   ```
6. `LOGIN_ENABLED` を `"true"` にして `deploy-worker.yml` で `accounts` を出し、上の `tk.account.preview` で確かめる

ドメインは Auth0 の既定（`st-prod.jp.auth0.com`）のまま使う。独自ドメインは当面付けない（本人指定 2026-12-23。無料プランでは確認用のカード登録が要る）。
あとから独自ドメインに替えると、issuer（`identities` の鍵）が変わり、パスキーも登録し直しになる。替えるなら `AUTH0_DOMAIN` のほかに、`identities` の移行と Google のリダイレクト URI の追加が要る。

## 確かめること（本物の Auth0 で）

手元の試験は偽の Auth0 を使っている。次は本物でしか分からない。

- Google とパスキーのそれぞれで、サインアップ・サインイン・もう1つの方法の追加
- パスワードを使うと断られること（Action の `event.authentication.methods` に `passkey` が入ること）
- iPhone の Safari と Android の Chrome での往復

## 公開の前に残っていること

- [ ] 利用規約とプライバシーポリシーの公開と、作成時の同意
- [ ] アカウントの削除（Auth0 側の利用者の削除を含む）
- [ ] MAGI の説明（`workers/magi2/personas.js` の `PRIVACY`）の「同期しない」を直す
- [ ] 上の「本物の Auth0 で」の確認

## 試験

```bash
cd workers && npm ci && cd ..
node --test .github/scripts/test-accounts.mjs
```
