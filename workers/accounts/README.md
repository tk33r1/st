# tk-st-accounts

tk.st のアカウント。サインイン（Auth0）、セッション、MAGI の会話と設定の同期を受け持つ。設計と決めた理由は [ログイン設計書](ログイン設計書.md)。

- 画面: トップページ（`index.html`）の左下、歯車の上の「アカウント」。`ACCOUNT_SYNC` の区画が同期の混ぜ方を決める
- API: `tk.st/user/*`（一覧は `src/index.js` の冒頭）
- DB: D1 `tk-st-accounts-db`

## 止め方

| 止めるもの | 操作 |
| --- | --- |
| ボタン | `index.html` の `ACCOUNT_PUBLIC` を `false` にする |
| 新しいサインイン | `wrangler.toml` の `LOGIN_ENABLED` を `"false"` にして出し直す。サインイン済みの人の同期・サインアウト・データとアカウントの削除は続く |

`ACCOUNT_PUBLIC` が `false` の間も、`https://tk.st/#account=preview` を開いたブラウザにだけボタンが出る（サーバーの準備が済んでいるとき。やめるときは `#account=preview-off`）。

## 初回の準備

鍵はすべて本人が入れる。コマンドは `workers/` で実行する。

1. Auth0: アプリ（一般的な Web アプリ）の Allowed Callback URLs に `https://tk.st/user/api/callback` を入れる
2. Auth0: 独自ドメイン `auth.tk.st` を付ける（2026-12-23 に確認済み）。Cloudflare の DNS の CNAME はプロキシを切ったまま（DNS のみ）、消さずに残す（証明書の更新に要る）
3. Auth0: Google の接続に、自分の Google Cloud の OAuth クライアントを設定する。リダイレクト URI は `https://auth.tk.st/login/callback`（Auth0 の共用キーは試験用で、独自ドメインとは併用できない）
4. Auth0: データベース接続のパスキーを有効にする（パスワードも使える）。ほかの接続はこのアプリで切る
5. D1 を作り、出力の `database_id` を `wrangler.toml` に貼る（2026-12-23 に作成済み）
   ```bash
   npx wrangler d1 create tk-st-accounts-db
   npx wrangler d1 execute tk-st-accounts-db --remote --config accounts/wrangler.toml --file accounts/schema.sql
   ```
6. `deploy-worker.yml` で `accounts` を出し、鍵を入れる（値は画面に出さず、貼り付ける。Cloudflare の画面の Variables and Secrets でもよい）。2つがそろうまでサインインは動かない
   ```bash
   npx wrangler secret put AUTH0_CLIENT_SECRET --config accounts/wrangler.toml
   npx wrangler secret put IP_SALT --config accounts/wrangler.toml
   ```
7. アカウントの削除: Auth0 で「マシンツーマシン」のアプリを1つ作り、Auth0 Management API の `delete:users` だけを許可する。その Client ID と Client Secret を、2つとも secret として入れる。そろうまで、画面に「アカウントを削除」は出ない
   ```bash
   npx wrangler secret put AUTH0_MGMT_CLIENT_ID --config accounts/wrangler.toml
   npx wrangler secret put AUTH0_MGMT_CLIENT_SECRET --config accounts/wrangler.toml
   ```
8. `https://tk.st/#account=preview` で確かめる

利用者ができたあとに `auth.tk.st` を変えると、issuer（`identities` の鍵）が変わり、パスキーも登録し直しになる。

## アカウントの削除

- 直前にもう一度サインインした本人だけが消せる。tk.st のデータはその場で消し、続けて Auth0 の利用者を消す。
- Auth0 側が失敗すると `users.status` が `deleting` のまま残り、毎日の片付けか、本人の次のサインインでもう一度試す。残っているかは `SELECT COUNT(*) FROM users WHERE status = 'deleting'` で分かる。
- D1 を Time Travel で戻すと、その後に削除した人も戻る。戻す前に `SELECT id, status FROM users WHERE status != 'deleting'` を控える。戻した後、そこに無い人を消し、`blocked` を付け直す（その間に作られた人は、もともと戻らない）。

## 確かめること（本物の Auth0 で）

手元の試験は偽の Auth0 を使っている。次は本物でしか分からない。

- Google・パスキー・パスワードのそれぞれで、サインアップ・サインイン・もう1つの方法の追加
- 「パスワードを忘れた」のメールが届き、決め直して入れること
- iPhone の Safari と Android の Chrome での往復
- アカウントの削除: 本人確認の戻りに `auth_time` が入ること、Auth0 の利用者の一覧から消えること、Google を選んだときに Google が確かめ直すか（Google にサインインしたままのブラウザでは、選ぶだけで通るかもしれない）

## 公開の前に残っていること

- [ ] Auth0 のメールの送信元の設定（最初から付いている送信は試験用で、パスワードの再設定のメールに要る）
- [ ] メールアドレスの持ち主の確認をどうするか（今は確認しないので、他人のアドレスで先に作れる。持ち主が後で入っても、先に作った人のサインインや足した方法は残る）
- [ ] 利用規約とプライバシーポリシーの公開と、作成時の同意
- [ ] アカウントの削除の鍵（「初回の準備」7）と、本物での確認
- [ ] MAGI の説明（`workers/magi2/personas.js` の `PRIVACY`）の「同期しない」を直す
- [ ] 上の「本物の Auth0 で」の確認

## 試験

```bash
cd workers && npm ci && cd ..
node --test .github/scripts/test-accounts.mjs
```
