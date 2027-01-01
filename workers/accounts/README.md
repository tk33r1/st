# tk-st-accounts

tk.st のアカウント。サインイン（Auth0）、セッション、MAGI の会話と設定の同期を受け持つ。設計と決めた理由は [ログイン設計書](ログイン設計書.md)。

- 画面: トップページ（`index.html`）の左下（歯車の上）とタイトルバーのサインイン入口（統合画面・同期状態と別アカウント切替確認）、および高権限のアカウント管理専用ページ（`/account/`、アクセス解析なし・厳格な CSP）。`ACCOUNT_SYNC` の区画が同期の混ぜ方を決める
- API: `tk.st/user/*`（一覧は `src/index.js` の冒頭）
- DB: D1 `tk-st-accounts-db`

## サインインの画面へ進む間

- ブラウザのサインインと新規作成は、始めてから1時間まで受け取る（`spanOf`。Auth0 が画面を待つ最長と同じ。2026-12-29 の本人の決定）。終わり近くに戻っても、コードには10分残す。アプリは、15分を過ぎた戻りを受け取らないので10分のまま。本人確認と方法の追加も、開いたままの画面から使われないように10分のまま。
- 画面は、離れてから75分までの戻りを、このタブで始めたサインインとして扱う（`ACCOUNT_AWAY`）。
- MAGI の書きかけ（文と添付）は `tk.signin.kept`、トップページで開いていたタブは `tk.signin.tabs` に、`sessionStorage` で控え、戻ったところで1回だけ戻す。取り消しても戻す。サインイン中に書いたものは、同じ人のときだけ戻す。一時チャットの中身は控えない。Android アプリは画面が残るので控えない。

## サインアウト

- トップページと MAGI の `ACCOUNT_LOGOUT` が同じ判断をする。管理画面は同じタブの sessionStorage に対象と時刻を置いてトップページへ戻す。URL だけでは実行せず、60秒以内で同じ利用者のときだけ受け付ける。押す前に、ほかの端末からのサインアウトや期限切れでサインインが終わっていても、管理画面が最後に見ていた利用者（`user`）として同じ手順に進み、端末を片付ける（`accountResumeLogout`）。別の人がサインインしていれば、何もしない。
- 先に全部同期し、端末には何も残さない（2026-12-28 の本人の希望）。例外は「前回使用」の印（`tk.account.last_method`。方法の名前だけで、だれのものかは入れない）で、サインアウトしても残す（2026-12-29 の本人の希望）。`accountSyncAll` が、つながるかを確かめ、途中の回答を止め、一時チャットと設定の書きかけを閉じ、画面の会話を保存し、同期し、端末の内容がすべてアカウントにあること（`accountUnsaved`）を確かめる。同期の時刻だけでは判断しない。
- 確かめられたら `POST logout` を送り、確かめた中身と同じときだけ端末から消す。ほかのタブには `BroadcastChannel`（`magi-tabs`）の `signedOut` で伝え、書きかけと一時チャットも片付ける。消すのを待つ間に書き始めた入力・設定は残して知らせる（`accountResetCleared`）。同期の削除要求は送らない。
- 送れないものがあるとき（つながらない、期限切れ、保存量の上限、大きすぎる会話、選んでいないカスタム指示、保存した会話を開けない）だけ止まり、理由と「再試行・キャンセル・同期せずにサインアウト」を出す。共有の端末で終われなくならないように、出口は必ず1つ置く。「同期せずにサインアウト」は、端末にしかない内容も消す。
- `POST logout` が届かないときも、この端末は片付ける。`tk.account.gone` に `ref` を残し、次に `GET session` が返ったところで `accountFinishGone` が終わらせる。それまではサインインしていないものとして見せ、新しいサインインの前にも終わらせる（トップページ・MAGI・`/account/` とも同じ）。全端末のサインアウトは、届くまで終えたことにしない。
- 「アカウントの切り替え」も、進む前に同じ `accountSyncAll` を通す。送れなければ進まない。選ぶ画面では、今のサインインに使った方法に「現在使用」と付ける（2026-12-29 の本人の希望）。`GET /user/api/session` の `user.by`（サインインの記録にある方法）を使い、それが無い古いサインインだけ `tk.account.last_method` で補う。どちらも無いか、このアカウントにつながっていない方法なら付けない。
- 別の人の内容が端末に残っているときは、送りも消しもせずにサインアウトし、残っていると知らせる。別の端末を遠隔でサインアウトしても、その端末の保存内容は消えない。
- Android アプリと端末のブラウザのセッションは別。サインアウトしても、認証アプリのコードを入れたブラウザは覚えておく（すべての端末のサインアウトで忘れる）。メールのコードは、毎回聞く。前の画面が送る `forget` は読まない。
- 公開は accounts Worker → 画面の順。スキーマ変更なし。

## 瞑想の進捗

サインイン中は、MAGI の同期が止まっていても、通常 → rain → forest → ocean → void の順に完遂した段階だけを保存する。
`GET /user/api/session` の `user.meditation` は 0〜5、`POST /user/api/meditation` は `{"stage":1}` のように次の段階を1つずつ送る。
既存の `sync_items` の `app='meditation'`、`id='progress'` の1行を使うのでスキーマの更新は不要。アカウントの削除で消える。
本人が決めた名前とアイコンも、同じ形で `app='profile'`（`id` は `name` と `icon`）の行に置く。`POST /user/api/profile` に `{"name":"…","icon":"data:image/webp;base64,…"}` の変えたい方だけを送り、`icon: null` で消す。取得は `GET /user/api/session` の `user.name`・`user.icon`。アイコンは画面が192pxに縮めたもので、24,000文字まで。
決めた名前は、MAGI が呼ぶ名前（`app='magi'`、`id='set:magi_personalization_v1'` の `preferred_name`）と同じものとして扱う。呼び方の欄がある 7.8 までのアプリが変えたら、同じトランザクションで決めた名前も変える（空にしたら消す）。名前を決めたときは、セッションを返すところで呼び方に写す（カスタム指示は残す）。各端末は、ふつうの同期で受け取る。`user.called` は、MAGI が呼ぶ名前があるか。サインインの方法から取った名前は、本人が「編集」で保存するまで写さない。
呼吸や音、手紙のパスワードは送らない。完遂時間は画面で判定する。ゲストの記録はタブの sessionStorage に置き、そのタブでサインインまたは新規登録したときに引き継ぐ。
サインイン直後にセッションを取得できなければ、再接続時、タブに戻ったとき、または再読み込み時に再試行する。引き継ぎ中はランダムな照合用の値を sessionStorage と localStorage に置き、別タブで新たなサインインがあれば以前の引き継ぎを取り消す。進捗やアカウント情報はこの照合に使わない。
先に accounts Worker をデプロイし、その後でトップページを公開する。

## 実績

トップページの実績も、サインイン中は自動で保存する。`sync_items` の `app='achievements'`、`id='record'` の1行を使うので、スキーマの更新は不要。アカウントの削除で消える。
`body` は `{"got":{"mat":1767000000000},"parts":{"file":["about"]}}` の形で、`got` は取った時刻、`parts` は途中まで集めたもの。MAGI に聞いた内容は入らない。
`POST /user/api/achievements` に同じ形で送ると、保存済みの分と足し合わせて返す。取得は `GET /user/api/session` の `user.achievements`。
実績は増えるだけなので、端末どうしの食い違いは起きない。取った時刻は先に保存した方を残す。「アカウント」の実績のうち、認証アプリ（`app`）、2つ以上のパスキー（`dup`）、AAL3（`aal`）は、「アカウントの管理」を開いたときに `account/account.js` が `parts` に入れ、トップページが渡して知らせる。どの実績があるかは画面が決め、サーバーは形と大きさ（4,000文字まで）だけを見るので、実績を足すときに Worker の変更は要らない。
サインインする前の記録は `tk.achievements.v1`、サインイン中は `tk.achievements.v1.<ref>` に置く。サインインすると前者を引き継いで消し、サインアウトすると、送ってから後者を消す。期限切れなどで終わったときは、まだ送れていない分があれば残し、次のサインインで送る。
通信の失敗でサインインの状態が分からない間は、`tk.achievements.v1.owner`（最後にサインインしていた人の `ref`。サインアウトで消す）の記録を見せる。
`user.achievements` を返さない前の Worker のときは、送らずにブラウザだけに残す。

## 投げ銭の実績

💎「満タン」（`oil`）は、Ko-fi か GitHub Sponsors で投げ銭をした人のアカウントに付く。33個目の実績で、「つながる」（ポートの SNS、手紙、別々の日の訪問と一緒）に置く。この区分とコンプリートのトロフィーに要る（2026-12-30 に本人が決定）。ほかの💎と同じく、取るまで名前と条件を隠す。これを足す前にコンプリートした人のトロフィーは、満タンを取るまで外れる（`achMerge`）。

- **知らせ**: 支払いがあると、Ko-fi が `POST /user/api/kofi`（合い言葉 `KOFI_TOKEN`。[資料](https://help.ko-fi.com/hc/en-us/articles/360004162298)）、GitHub が `POST /user/api/sponsors`（署名 `SPONSORS_SECRET`。[資料](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)）に送る。Ko-fi は支払いのメールアドレス、GitHub は利用者の番号（Auth0 の `github|番号` と同じ）で見分ける。数えるのは、1回と毎月の投げ銭だけ。
- **付ける時**: 同じアドレス（Auth0 で確かめ済みのもの）か同じ GitHub の人がいれば、すぐに付ける。いなければ、`IP_SALT` で変えた hash だけを `tips` に最長1年置き、サインイン、方法の追加、1日1回の Auth0 の確認のときに、本人のすべての方法と照らして付けて消す。画面は待たせず、裏で行う。待っている投げ銭が無い間は、Auth0 に余分に聞かない。別のアドレスで毎月払っている人の分は、支払いのたびに `tips` に置かれ、最後の支払いから1年で消える。
- **アドレスが違う人**: `/account/#tip` で、支払いに使ったアドレスを入れ、届いたコードで確かめる（`POST tip`・`tip/verify`）。メールは、そのアドレスの投げ銭が待っているときだけ送る。無くても同じ返事をするので、だれが投げ銭をしたかは分からない。1人5回、1つのアドレスに5通、全員で10通まで（`TIP_DAILY`）で、共通枠の60通にも入る。行き方は、Ko-fi のお礼の文と、特定商取引法に基づく表記のリンク。
- **画面との分担**: サーバーは `parts` に `oil` を入れ、次に画面が開いたときに画面が獲得にして知らせる。画面から届いた `oil` は、サーバーが付けた人の分だけ受け取る。
- **付かないもの**: Lightning（だれの支払いか分からない）、支払いのときに知らせを受け取る用意が無かったもの。返金の知らせは Ko-fi から来ないので、返金しても外さない。
- **残さないもの**: 名前、メッセージ、金額、メールアドレス。記録（Workers Logs）には結果だけを書く。`given` 付けた、`kept` 待っている、`other` 投げ銭ではない、`test` テスト送信、`no-address` アドレスが無い。
- `IP_SALT` を替えると、待っている投げ銭は、だれのものか分からなくなる。

準備（本人が行う。順番どおりに。合い言葉と鍵は、チャットにもリポジトリにも書かない）:

1. `deploy-worker.yml` で `accounts` を出す（`tips` の表は、このとき作る）
2. Ko-fi の Webhooks の画面（https://ko-fi.com/manage/webhooks ）の Verification Token を、secret の `KOFI_TOKEN` に入れる。Webhook URL に `https://tk.st/user/api/kofi` を入れ、テスト送信をする。記録に `test` が出れば届いている
3. GitHub Sponsors の Dashboard > Webhooks > Add webhook で、Payload URL を `https://tk.st/user/api/sponsors`、Content type を `application/json`、Secret を `SPONSORS_SECRET` と同じ値にする
4. Ko-fi の Payment Settings のお礼の文に、`https://tk.st/account/#tip` を書く

止めるときは、`KOFI_TOKEN` か `SPONSORS_SECRET` を消す。付いた実績は残る。

## 止め方

| 止めるもの | 操作 |
| --- | --- |
| ボタン | `index.html` の `ACCOUNT_PUBLIC` を `false` にする |
| 新しいサインイン | `wrangler.toml` の `LOGIN_ENABLED` を `"false"` にして出し直す。サインイン済みの人の同期・サインアウト・データとアカウントの削除は続く |
| 2つ目のパスキーを作るページ | `PASSKEY_ADD` を `"false"` にして出し直す。Auth0 が断り続けるとき（ログの `passkey_add_failed`・`passkey_add_refused`）。止めている間は、2つ目からのパスキーの追加を案内しない。足してあるパスキーは、そのまま使える |
| パスキー追加時の表示設定引き継ぎ | `PASSKEY_DISPLAY` を `"false"` にして出し直す（段階2A の切戻し先: コミット `3d1271ad9985ec79d555bdee2b0176e936f59725` / Version ID `724a2d6e-6f90-4e28-87c3-1c4faa287aec`）。新旧どちらの取引形式も読んだまま、新規の取引への表示設定の保存だけを止める（切戻し時も新形式の取引が完了・失効するまでこの版を使う） |
| 管理モーダル（`account.tk.st`） | 先にトップページの入口を旧 `/account/` に戻し、進行中の本人確認が失効してから `wrangler.toml` の `PANEL_ORIGIN` を空にして出し直す（`PANEL_ORIGIN` 1つで CORS と `account.tk.st/return` の両方を制御しているため、本人確認が残っている間に空にすると戻り先が 404 になる）。その後に `account.tk.st` の Custom Domain を外す |
| Cookie の入れ替え | `COOKIE_TURN` を `"false"` にして出し直す。本人が次々にサインアウトになるとき（ログの `old-cookie-out` が続く）。止めても、サインインは続く |
| 入った時刻の確かめ | `SIGN_IN_TIME` を `"false"` にして出し直す。Auth0 か認証先が `auth_time` を返さず、入れない人が出たとき（ログの `redeem_failed` に `no_auth_time`）。本人確認では確かめ続ける。止めている間は、サインアウトの後の守りが弱くなるので、直ったらすぐ戻す |

`ACCOUNT_PUBLIC` が `false` の間も、`https://tk.st/#account=preview` を開いたブラウザにだけボタンが出る（サーバーの準備が済んでいるとき。やめるときは `#account=preview-off`）。

Cookie の入れ替えで困ったときは、前の版に戻さず、`COOKIE_TURN` で止める。前の版の Worker に戻すと、ブラウザの全員がサインアウトになる（2026-12-28 より前の版は、入れ替える形の Cookie を読めない）。アプリは続く。入り直せば使え、データは消えない。

1人をすぐに止めるときは、`users.status` を `blocked` にする（次の通信から止まる）。Auth0 の管理画面で止めるだけだと、サインイン中の画面に効くのは、最長で約1日あとの、次に使ったとき。

Auth0 で Management API の権限を足したときや、鍵を替えたときは、効くまで最長1時間かかる（トークンをメモリで使い回すため）。急ぐときは、Worker を出し直す。

## 記録

不正アクセスや障害のあとで調べるために、サインインと、アカウントを変える操作の結果を、Cloudflare の Workers Logs に1行ずつ残す（`src/index.js` の `record`）。見る場所は、Cloudflare の Workers & Pages > tk-st-accounts > Observability。最長7日で消える（2026-12-26 時点で、延ばせない）。

```json
{"event":"account","id":"…","action":"GET /user/api/callback","intent":"login","result":"signed-in","status":303,"user":"users.id","from":"IP アドレスを変えた値","app":false}
```

- `action` が `auto` の行は、サーバーが自分で終わらせたもの（`password-changed-out` はパスワードが変わったとき、`password-shut` はパスワードの入口を閉じて、ほかの端末をサインアウトしたとき、`old-cookie-out` は入れ替えたあとの古い Cookie が使われたとき、`auth0-blocked-out` と `auth0-gone-out` は、入った方法が Auth0 で止められたか消えていたとき、`delete-finished` は残っていた Auth0 側の削除が済んだとき）。同じ通信の行は、Cloudflare が付ける `$metadata.requestId` でまとまる。
- `intent` は、始めた目的（`login`・`link`・`delete` など）。`POST /user/code` では、通ったコードの種類（`mail`・`app`・`recovery`・`rescue`）。`passkey` は、「パスキーで続ける」を押した人。
- `user` で1人の操作を、`from` で同じ接続元の操作をまとめて見る。`from` は `IP_SALT` を替えると、前とつながらない。
- 開くだけの操作と同期は書かない。IP アドレス、URL の中身、Cookie、コード、メールアドレス、名前、会話も書かない。
- 通信ごとの記録（`invocation_logs`）は、URL とヘッダーをまとめて残し、接続元の IP アドレスと、サインインの途中の値が入る。`wrangler.toml` で切ってあり、戻さない。
- 料金: 無料プランは、アカウント全体で1日0.5GBまで。超えると、その日（UTC）は記録が止まる。有料プランは、月50GBと、保存10GB月までが込み（[Cloudflare Observability の料金](https://developers.cloudflare.com/observability/pricing/)、2026-12-26 確認）。
- 書く項目か期間を変えたら、`/privacy/` の1と5と6も直す。

## 初回の準備

鍵はすべて本人が入れる。コマンドは `workers/` で実行する。

1. Auth0: アプリ（一般的な Web アプリ）の Allowed Callback URLs に `https://tk.st/user/api/callback` を入れる。Application Login URI と、テナントの設定（Settings > Advanced）の Tenant Login URI には `https://tk.st/#account=sign-in` を入れる（期限の切れたサインインの画面を開いた人が、Auth0 のエラーで止まらず、tk.st のサインインの画面に戻る）
2. Auth0: 独自ドメイン `auth.tk.st` を付ける（2026-12-23 に確認済み）。Cloudflare の DNS の CNAME はプロキシを切ったまま（DNS のみ）、消さずに残す（証明書の更新に要る）
3. Auth0: Google の接続に、自分の Google Cloud の OAuth クライアントを設定する。リダイレクト URI は `https://auth.tk.st/login/callback`（Auth0 の共用キーは試験用で、独自ドメインとは併用できない）。GitHub の接続には、GitHub の Settings > Developer settings > OAuth Apps で作ったアプリを設定する。Authorization callback URL は同じ `https://auth.tk.st/login/callback`、Permissions は何も選ばない（公開プロフィールだけを受け取る）。LINE の接続には、LINE Developers で作った LINE ログインのチャネルを設定する。コールバック URL は同じで、チャネルを「公開」にするまで作った本人しか入れない
4. Auth0: データベース接続のパスキーを有効にする（パスワードも使える）。Attributes の Email で「Verify email on sign up」をオン、方法を OTP にする（コードを入れるまで利用者ができない。切ると、他人のアドレスで先に作れてしまうので切らない）。ほかの接続はこのアプリで切る
   - データベース接続の Passkey 設定で **Local Enrollment** だけをオフにする。スマホの QR で本人確認したあと、今の端末への保存は提案しない。パスキー自体と Progressive Enrollment（パスワードで入ったあとの案内）は変更しない。追加はアカウント管理の「パスキーを追加」から行う。
   - 確認時は、別の端末のパスキーでサインイン・再接続し、作成の提案を挟まず元の画面に戻り、鍵の数が変わらないことを確かめる。明示的に追加するときだけ、本人確認後に保存先を選ぶ。
   - 画面の文言は、Branding > Universal Login > Edit text and translations で、日本語も英語も「サインイン」（Sign in）にそろえる。`login-id` の `forgotPasswordText`（「アカウントにサインインできませんか？」/ Can't sign in to your account?）は、`/account/` とメールの文が名前で引用しているので、変えたら `account/account.js` と `src/mail.js` も直す。既定に戻すと「ログイン」になる
   - 説明の文は、テナント名（`${companyName}`）を使わず「tk.st」と書き、新しく作る操作は「新規作成」と呼ぶ（2026-12-29 の本人の決定）。変えるのは次のとおり。`pageTitle` は、うしろの「| ${clientName}」を残す。

     | 画面 | 項目 | 日本語 | English |
     | --- | --- | --- | --- |
     | `login-id` | `description` | tk.st にサインインします。 | Sign in to tk.st. |
     | `login-id`・`login-password` | `signupActionLinkText` | 新規作成 | Create an account |
     | `login-password` | `description` | パスワードを入力してください。 | Enter your password. |
     | `signup-id` | `title` | アカウントを新規作成 | Create an account |
     | `signup-id` | `description` | tk.st のアカウントを作ります。 | Create your tk.st account. |
     | `signup-id` | `pageTitle` | アカウントを新規作成 | Create an account |
     | `signup-password` | `title` | アカウントを新規作成 | Create an account |
     | `signup-password` | `description` | tk.st で使うパスワードを決めてください。 | Set your password for tk.st. |
     | `signup-password` | `pageTitle` | パスワードを決める | Create a password |
     | `passkey-enrollment`・`passkey-enrollment-local` | `description` | tk.st で使うパスキーを作ります。 | Create a passkey for tk.st. |
     | `email-identifier-challenge` | `invalid-user` | （既定の文の「サインアップ」だけを「新規作成」に替える） | Account not found. Go back and select Create an account. |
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
7. アカウントの削除: Auth0 で「マシンツーマシン」のアプリを1つ作り、Auth0 Management API の `delete:users`・`read:authentication_methods`・`delete:authentication_methods`・`read:users` だけを許可する（真ん中の2つは、「アカウントの管理」でパスキーの有無を出し、外すため。`read:users` は、登録したメールアドレスを本人の画面に出し、パスワードを変えるメールを送り、変えたあとに前からのサインインを終わらせるため。無くてもアカウントの削除は動く）。その Client ID と Client Secret を、2つとも secret として入れる。そろうまで、画面に「アカウントを削除」は出ない
   ```bash
   npx wrangler secret put AUTH0_MGMT_CLIENT_ID --config accounts/wrangler.toml
   npx wrangler secret put AUTH0_MGMT_CLIENT_SECRET --config accounts/wrangler.toml
   ```
8. メールアドレスの変更（使うときだけ）: 次の2つがそろうまで、画面に「変更」は出ない
   - 手順7のアプリに、Management API の `update:users` を足す
   - Resend で、`tk.st` 限定・送信専用（Sending access）のキーをもう1つ作り、secret として入れる（Auth0 に入れたキーとは分ける。片方だけを止められるように）
     ```bash
     npx wrangler secret put RESEND_API_KEY --config accounts/wrangler.toml
     ```
9. パスキーがある人のパスワードを閉じる（使うときだけ）: 次の順に行う。先に 2 をすると、画面には「オフ」と出るのに、パスワードで入れてしまう
   1. Auth0 の Actions > Library で Post Login の Action を作り、`auth0-action.js` の中身を貼って Deploy する。Actions > Triggers > post-login に置いて Apply を押す
   2. 新しい画面が公開されたあとで、`wrangler.toml` の `PASSWORD_GUARD` を `"true"` にしてデプロイする（古い画面は、知らせの付いた結果を失敗と出す）
10. パスワードの有無を画面に出す（使うときだけ）: Auth0 の Applications > APIs で My Account API を有効にし（戻せるかは資料に無い）、**Application Access** で手順1のアプリの User-Delegated Access に `read:me:authentication_methods` だけを許可する。Settings の Access Settings で、同意の画面を飛ばす設定（Allow Skipping User Consent）を確かめる。そのあとで `wrangler.toml` の `AUTH0_ACCOUNT_API` を `"true"` にしてデプロイする。許可が無いと Auth0 はすぐに断るが、Worker がこのトークン無しでやり直すので、サインインは止まらない（ログに `account_api_refused` が出続ける）
11. パスワードで入る人へのメールのコード（使うときだけ）: 手順7・8・9の1がそろってから、`wrangler.toml` の `PASSWORD_CODE` に、公開する日時（`"2026-12-26T00:00:00+09:00"` の形）を入れてデプロイする。それより前に作ってあったパスキーは、確かめたものとして扱う。`RESEND_API_KEY` が無い間は、聞かずに通す。Action（手順9の1）が無いと、パスキーの人にも聞く
12. 認証アプリとリカバリーコード（使うときだけ）: 手順11のあとに、鍵を暗号にする値を secret として入れる。入れるまで、画面の「認証アプリ」には「いまは使えません」と出る（32文字より短いときも同じ）。32文字以上のランダムな値（`openssl rand -hex 32`、またはパスワードマネージャーで作った64文字）にし、控えをパスワードマネージャーに残す
    ```bash
    npx wrangler secret put TOTP_KEY --config accounts/wrangler.toml
    ```
13. `https://tk.st/#account=preview` で確かめる
14. パスワードを決めたあとの案内: Auth0 の Actions > Library で「Password Reset / Post Challenge」の Action を作り、`auth0-reset-action.js` の中身を貼って Deploy する。Actions > Triggers > password-reset-post-challenge に置いて Apply を押す。画面を公開してから行う（先にすると、サインインの画面が開かない）。無料プランで使えるかは、資料に書いていない

15. 「パスキーを追加」でパスキーを作るページ（使うときだけ）: 手順10・12のあとに、次の順に行う
    1. Auth0 の Applications > APIs > My Account API > **Application Access** で、手順1のアプリの User-Delegated Access に `create:me:authentication_methods` を足す（`read:me:authentication_methods` は残す）
    2. Auth0 の Applications > 手順1のアプリ > Settings の **Cross-Origin Authentication** で、Allow Cross-Origin Authentication をオンにし、Allowed Origins (CORS) に `https://passkey.auth.tk.st` を足す（オフの間は入力できない。[サポートの記事](https://support.auth0.com/center/s/article/auth0-myaccount-api-passkey-enrollment-returns-unexpected-registration-response-origin-error)）。Allowed Web Origins は空のままにする。無いと、登録のときに Auth0 が断る（ログの `passkey_add_failed`）
    3. `PASSKEY_ADD` が `"false"` のまま Worker を出す。`passkey.auth.tk.st` の DNS の行と証明書は、このとき Cloudflare が作る（[Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)）
    4. `https://passkey.auth.tk.st/` が開くことを確かめてから、`PASSKEY_ADD` を `"true"` にして出し直す

利用者ができたあとに `auth.tk.st` を変えると、issuer（`identities` の鍵）が変わり、パスキーも登録し直しになる。

## アカウントの削除

- 直前にもう一度サインインした本人だけが消せる。tk.st のデータはその場で消し、続けて Auth0 の利用者を消す。サインインの方法を1つ外したときも同じで、外した方法だけを `removing` の利用者に付け替えてから消す。
- Auth0 側が失敗すると `users.status` が `deleting` か `removing` のまま残り、毎日の片付けか、本人の次のサインインでもう一度試す。残っているかは `SELECT COUNT(*) FROM users WHERE status IN ('deleting', 'removing')` で分かる。
- D1 を Time Travel で戻すと、その後に削除した人と、外した方法も戻る。戻す前に `SELECT id, status FROM users WHERE status NOT IN ('deleting', 'removing')` と `SELECT issuer, sub, user_id FROM identities` を控える。戻した後、そこに無い人を消し、`blocked` を付け直す（その間に作られた人は、もともと戻らない）。`identities` も、控えに無い行と `user_id` が違う行を消す（外した方法で、また入れてしまう）。

## パスワードで入る人へのメールのコード

- パスワードで入る人に、毎回、登録したアドレスに届くコードを聞く。画面は Worker が出す `/user/code` の1つだけで、サイト、MAGI の Web アプリ、Android アプリ（端末のブラウザ）が同じものを通る。未確認のパスキーが残っている人が、パスキーで本人確認をするとき（アカウントの削除など）も、同じ画面でコードを聞く。
- 送れるのは1日に、1人が同じ回線で入れないまま5通（入れたら数え直す）、どの回線からでも合わせて10通、同じ回線から20通、作って7日たたないアカウントを合わせて20通、全員で50通まで（`CODE_DAILY`）。メール変更コード（`EMAIL_DAILY`: 1人5・回線5・新規5・全体10）とパスワード再設定メール（`RESET_DAILY`: 1人5・回線5・新規5・全体10）と合わせて、共通枠 `mail-all` を1日60通（UTC）で頭打ちにする（投げ銭のコード `TIP_DAILY`: 全体10 も同じ枠。D1 の1文で個別上限と `code-all`・`email-all`・`password-all`・`tip-all` の合計を同時に検査し、予約と取消しで同じ UTC 日を使う。止めたのはログの `code_limit` で分かり、`code_limit mail-all` と機能別の制限を区別できる）。
- Resend の無料プランは1日100通・月3,000通まで（https://resend.com/pricing 、2026-12-25 に確認）。2026-12-30 に Resend ダッシュボード（Free プラン・ドメイン `tk.st`）のキー名から、`workers/accounts`・`workers/magi2`・`workers/dj-offer`・Auth0 に加え、GitHub Actions（送信のみ）と Gmail SMTP（フルアクセス）のキーも同じアカウントで枠を共有していることを確認した（各サービスの環境変数との照合は未実施）。同じ枠を使う送信の内訳は、`workers/accounts` の共通枠60通＋セキュリティ通知15通＋リカバリーコード停止通知5通＝最大80通、`workers/magi2` のバグ報告（全体10通/日、1 IP 5通/日）と運用通知、Auth0 の直接送信（サインアップ OTP・ログイン画面のパスワード再設定）、`workers/dj-offer` の出演オファー、および GitHub Actions / Gmail SMTP。Worker の上限は受付上限であり、Resend の残量や受信者への到達を保証しない。公開時と日々の確認では Resend の Usage で日次（UTC 0時更新）・月次の残量と更新日を確認し、月次残量を当日を含む残り日数で割った1日あたりの残量が直近7日の平均を下回る場合は、送信抑制や有料化を検討する。使い切ると、その日はパスワードで入れない。会員が増えて Resend を有料にしたら上限を上げる。ログの `code_asked` の後ろに `sent`・`unsent`・`own`（その人の分を使い切った）・`many`（回線か全員・共通枠の分を使い切った。パスキーの人は、その人の分も）・`unsure`・`late` が出る。
- 送れない障害が続くときは、`PASSWORD_CODE` を空にしてデプロイすると、聞かずに通す。戻すときは、前と同じ日時を入れる（新しくすると、その間に他人が作ったパスキーも、確かめたことになる）。
- パスワードで入るたびに1通使うので、使う人が増えると50（共通60）に届きやすい。`code_limit code-all` や `code_limit mail-all` が出たら、Resend の残量を確認して有料化と上限引き上げを検討する。
- 「今日はもう送れません」と言われた人には、パスワードを決め直してもらう。その人の分は数え直すので、すぐに送れる（全員の50・共通60と回線の20は戻らない）。
- メールを見られない人は、サインイン中の端末を使うか、ほかの方法で入ってもらう。どれも無い人は、本人かを確かめられないので開けない（パスワードを忘れてメールも見られない人と同じ）。

## 認証アプリとリカバリーコード

- 「アカウントの管理」で、だれでも登録できる（2026-12-28 から。それまでは、パスワードのある人だけ）。登録した人には、初めてのブラウザから、パスワード、Google、GitHub、LINE で入るときと、サインインの方法を足すときに、アプリのコードかリカバリーコードを聞く（確かめたパスキーで本人確認をして、パスキーを足すときは聞かない）。メールには切り替えられない。
- 知らせのメールは、認証アプリとリカバリーコードのほか、パスキーの追加・削除、サインインの方法の追加・削除、新しいパスワードのときにも送る。コード・メール変更・再設定の共通枠（`mail-all`: 60通）とは完全に別の保護枠とし、リカバリーコードを止めた知らせは全員で1日5通・1人1通まで、ほかの知らせは全員で1日15通まで・1人5通まで・作って7日たたないアカウントを合わせて5通まで（`NOTICE_DAILY`。止めたのは、ログの `code_limit notice-…` で分かる）。共通枠を使い切っても通知2枠は独立して残る。Resend を有料にしたら上げる。
- `TOTP_KEY` を替えるか消すと、登録した全員のアプリのコードが合わなくなる（ログに `totp_key` が出る）。リカバリーコードは `IP_SALT` で hash にしてあるので、そのまま使える。`IP_SALT` を替えると、リカバリーコードが使えなくなる。
- `PASSWORD_CODE` を空にすると、認証アプリの人にも聞かずに通し、画面からも消える。登録は残り、戻せばまた聞く。
- アプリもリカバリーコードも失くした人は、コードを入れたことのあるブラウザか、パスキーがあれば、それで入ってもらう。無い人は、次の「パスキーを失くして入れない人」と同じく、登録してあるアドレスへの知らせ、本人の返信のあと、時間をおいてから外す。外すと、パスワードの人はメールのコードに戻り、Google などで入るときは聞かない。Google だけの人は `sub` を `google-oauth2|…` にする。

  ```bash
  npx wrangler d1 execute tk-st-accounts-db --remote --config accounts/wrangler.toml --command "DELETE FROM sync_items WHERE app = 'totp' AND user_id = (SELECT user_id FROM identities WHERE sub = 'auth0|…')"
  ```

## パスキーを失くして入れない人

リカバリーコードを保存してある人は、自分で戻れる。パスワードで入ると、`/user/code` で「パスキーで続ける」をすすめるので、下の「リカバリーコードを使う」を押してコードを入れる。パスワードを忘れたか、まだ無い人は、先にサインインの画面の「アカウントにサインインできませんか？」から決める。通ると、その画面でだけ、1時間、失くしたパスキーを外すときの本人確認にパスワードを使えるので、外して、新しいパスキーを作る（パスワードの入口は開かない）。コードはアカウントに1つで、パスキーを作ったときに自動で出る。その前からパスキーがある人には、次にパスキーで入ったときに出る。失くした人は「アカウントの管理」のパスキーの欄で作り直す（認証アプリのある人は、そちらの10個を両方に使う）。

リカバリーコードも、ほかの方法も無い人は、お問い合わせページから連絡してもらう。対応するかどうかと、かかる日数は約束しない（2026-12-28 の本人の希望）。画面にも、返信にも、日数を書かない。メールだけですぐに開けると、パスキーで守る意味が無くなる。

1. 登録してあるメールアドレスに、こちらから知らせる（問い合わせに書かれたアドレスには返さない）。「パスワードで入れるようにします。心当たりが無ければ止めるので、返信してください」と書く。
2. 本人の返信があり、時間をおいても「止めてほしい」という連絡が無ければ開ける。待つのは、なりすましに本人が気付けるようにするためで、長さは決めていない。Auth0 の User Management で本人を探して `user_id`（`auth0|…`）を控え、次を実行する。

   ```bash
   npx wrangler d1 execute tk-st-accounts-db --remote --config accounts/wrangler.toml --command "INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT user_id, 'password', 'gate', 1, 'open:' || ((unixepoch() + 86400) * 1000), 18, unixepoch() * 1000 FROM identities WHERE sub = 'auth0|…' ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at"
   ```
   開いているのは24時間。過ぎると自動で閉じるので、開けたことをすぐに知らせる。
3. パスワードを決め直して入れたら、失くしたパスキーを外し、新しいパスキーを作ってもらう。

全員のパスワードをすぐに開けるときは、`PASSWORD_GUARD` を `"false"` にしてデプロイする。

## MAGI のアプリ

- 出す順: この Worker → 画面（`main` へのマージ）→ 新しい APK。画面が先に出ると、方法・言語（`ui_locales`）を指定したサインイン、`/account/` への戻り先、アプリへ戻る道が無い。
- Android アプリの署名の鍵を替えたら、`/.well-known/assetlinks.json` の SHA-256 も替える（`keytool -printcert -jarfile <apk>`）。
- アプリからのサインインと同期だけを止めるときは、`wrangler.toml` の `APP_SIGN_IN` を `"false"` にしてデプロイする。アプリは合い鍵を持ったまま待ち、戻せば続きから同期する。

## 確かめること（本物の Auth0 で）

手元の試験は偽の Auth0 を使っている。次は本物でしか分からない。Auth0 の仕様として前提にしていることと根拠は、設計書の 7 にまとめてある。

- Google・GitHub・LINE・パスキー・パスワードのそれぞれで、サインアップ・サインイン・もう1つの方法の追加
- 「パスワードを忘れた」のメールが届き、決め直して入れること
- iPhone の Safari、iPhone のホーム画面に追加した MAGI、Android の Chrome での往復
- Android アプリ: 署名した APK で、サインインのあとアプリへ自動で戻ること（`adb shell pm get-app-links st.tk.magi` が `tk.st: verified`）、戻らないときにボタンで戻れること、パスキーで入れること
- サインインの方法を1つ外すこと（Auth0 の利用者の一覧からも消える）、「パスキーを追加」でパスワードのあとにパスキーを作る画面が出ること
- パスキーの一覧: 端末とブラウザの組み合わせごとに、保存先の名前、端末、「同期なし」が実際と合うこと。1つだけ外せること
- メールアドレスの変更: コードが届き、替えた後に新しいアドレスとパスワードで入れて、作ってあるパスキーでも入れること。前のアドレスに知らせが届くこと
- パスキーを追加: いまのパスキーで本人確認をしたあと、パスキーを作るページが開き、YubiKey、スマートフォン（QR コード）、この端末のそれぞれに作れて、作ったものだけで入れること。もうある保存先を選ぶと断られ、前のパスキーが使えるままなこと（断られなければ、Auth0 の一覧に `key_id` が載っていない。ログの `passkey_no_key`）。Android の Chrome と iPhone でも YubiKey に作れること
- パスワードの入口: パスキーを作ると知らせが出ること、パスワードでは断られ、パスキーでは入れること、「アカウントの管理」のスイッチで1時間だけ開けられること
- メールのコード: パスワードで入るとコードが届き、入れると入れること。サインアウトして入り直しても、また聞かれること。Android アプリから始めたとき、コードのあとにアプリへ自動で戻ること（戻らなければボタンが出る。自動で戻ることは、2026-12-25 に本物で確認）
- 認証アプリ: Google Authenticator と Apple のパスワードで、QR コードとキーのどちらからも登録できること。初めてのブラウザでアプリのコードを聞かれ、リカバリーコードでも入れること。サインアウトして同じブラウザから入り直すと、聞かれないこと。スマートフォンの「この端末のアプリで開く」（`otpauth://`、管理モーダル `account.tk.st` 内を含む）で、アプリが開くこと。知らせのメールが届くこと。Google だけのアカウントでも登録でき、初めてのブラウザから Google で入ると聞かれること
- 方法の追加: アカウントを作ってから10分たっていれば本人確認に進み、戻ってから足せること。認証アプリの人は、代わりにコードを聞かれること
- アカウントの削除: 本人確認の戻りに `auth_time` が入ること、Auth0 の利用者の一覧から消えること、Google を選んだときに Google が確かめ直すか（Google にサインインしたままのブラウザでは、選ぶだけで通るかもしれない）
- 端末の一覧: ブラウザと Android アプリが、それぞれ1行で出ること。選んだ端末だけがサインアウトすること
- 管理モーダルの「戻る」（Android の Chrome）: 編集中に「戻る」を続けて押しても入力が残り、破棄の確認から閉じられて、「アカウントの管理」をもう一度開けること
- 知らせのメール: パスキーを足したか外したとき、方法を足したか外したとき、パスワードを決め直したときに、1通ずつ届くこと
- テーマ統一と COOP（`Cross-Origin-Opener-Policy: same-origin`）: `/account/*`・`/user/code`・`/user/recovery`・`/user/app`・`passkey.auth.tk.st` で明暗・アクセント色（`zen` 含む）が反映され、規約の別タブ、Google・GitHub・LINE・Auth0 の OAuth 往復、iPhone PWA、Android Custom Tab に副作用が無いこと

## 段階4の表示設定と実機確認

2026-12-30（日本時間）、本番のカスタムドメインと RP ID がともに `auth.tk.st` であることを確認。Branding → Universal Login → Update branding theme → Borders で、本人承認のあった角丸3か所だけを公開した。公開完了の表示と、再読み込み後の値を確認した。Login ID の日英プレビューでも説明と新規作成リンクを確認した。実際のサインインと端末での検証は下表のとおり。

| 項目 | 変更前 | 変更後 |
| --- | --- | --- |
| Primary button | `#08734f` | 変更なし |
| Background color | `#f5f7f8` | 変更なし |
| Button border radius | 8px | 4px |
| Input border radius | 8px | 4px |
| Widget corner radius | 14px | 12px |
| ロゴ | `https://tk.st/images/favicons/st-favicon.png`、中央、サイズ 52 | 変更なし |
| Login ID（日本語） | 「tk.st にサインインします。」「新規作成」 | 変更なし |
| Login ID（英語） | “Sign in to tk.st.” / “Create an account” | 変更なし |

切り戻す場合は同じ Borders でボタン・入力欄・外枠を順に 8px・8px・14px に戻して公開し、再読み込み後の値と日英の表示を確認する。Git を戻しても Auth0 の設定は戻らない。

実施したら日付・OS・ブラウザまたはアプリの版・結果を記録する。コード、秘密値、個人情報は記録しない。

| 環境 | 確認する往復 | 結果 |
| --- | --- | --- |
| PC の Chrome・Safari | 日英のサインインと新規作成、Google・GitHub・LINE の往復、規約の別タブ、YubiKey とスマートフォンの QR によるパスキー追加・取り消し、リカバリーコードの保存 | Chrome で一部確認。下記参照。Safari・GitHub・LINE・新規登録完了・鍵の登録と復旧は未確認 |
| iPhone の Safari・ホーム画面の PWA | 明暗と ZEN、再サインイン後の戻り先、認証アプリの登録、PWA の更新とオフライン再起動 | 未確認 |
| Android の Chrome・署名済み MAGI アプリ | Custom Tab から App Link での復帰と復帰ボタン、本人確認を取り消して再試行、管理からの復帰とサインイン結果の区別 | 未確認 |

### 段階4・5の検証記録（2026-12-31、日本時間）

本番の [Pages 配信版](https://github.com/tk33r1/st/commit/33662d935ce9c53356a7d6d9c175d24b644675bd) と [accounts Worker の公開記録](https://github.com/tk33r1/st/actions/runs/52720575424) を照合。以下の本番確認はデスクトップ版 Chrome で実施した。OS・ブラウザの詳細な版は未取得。

| 対象 | 本番で確認した結果 |
| --- | --- |
| 段階4・認証画面 | Google でのサインインと、管理から開始した Google の再サインインが完了。Auth0 の英語の新規登録・サインイン画面で背景色 `#f5f7f8`、主ボタン `#08734f`、ボタンと入力欄 4px、外枠 12px を確認。登録は完了させていない。日英の切り替えメニューから各言語の規約と保護方針が別タブで開き、元画面が残った。 |
| 段階5・表示と操作 | 英語の通常表示と日本語のダーク・青を確認。日本語の管理画面はトップと同じ `#60a5fa`。専用フレームに言語切替やサイトに戻るリンクはない。端末一覧と一階層戻る操作を確認。表示名を一時変更して保存し、元に戻した後に開き直して一致を確認。表示設定も復元した。 |
| 段階5・離脱 | ×、Esc、背景クリックの各操作で編集中は破棄前の確認が出た。取消で入力を維持し、破棄後は保存値が変わらなかった。通常の開閉では元のボタンにフォーカスが戻り、コマンド欄と MAGI の下書きも維持された。 |
| 段階5・本人確認からの復帰 | パスキー追加の入口から本人確認後、同じモーダルに「Add a passkey」が表示され、下書きを復元した。続いて Auth0 登録画面まで進み、登録せずブラウザで戻っても下書きが残った。Web 版 MAGI → `/account/` → Web 版 MAGI でも下書きが復元された。 |
| 段階5・計測 | Tag Assistant で、3回の開閉前後でトップの GA4 ページビューは2件のまま。続いて URL が変わるプロフィール操作で3件になった。トップのコンテナ再読み込みなし。管理画面からの全通信を本番でフレーム別に採取したものではない。 |

**自動試験**　[本番と同じコミットでの検査](https://github.com/tk33r1/st/actions/runs/52720523927) と [スマホ幅の追加検査](https://github.com/tk33r1/st/actions/runs/52835632977) は成功。追加検査の関連4群はアカウント156件、実績29件、管理画面等11件、入口・復帰9件。計205件合格。別途 Web 版 MAGI の旧キャッシュ更新とオフライン起動、Android の検査も成功した。

- Chrome for Testing 159.0.8154.6 で幅320px（日本語・ダーク・ZEN）と390px（英語・ライト・青）のタッチ操作を検査。高さ310pxでの編集取消、閉じる操作、親の下書き保持、子だけ未認証の応答を返した後の再試行を確認した。子からの既知の計測先（Ahrefs・GTM・Clarity）への要求を模擬環境で監視した。
- 実際の Cookie 制限やソフトキーボード、フレーム別の本番計測、iOS Safari・Android Chrome の操作、署名済み Android の Custom Tab → App Link は引き続き実機での確認が必要。上表の未確認項目と、下記の Auth0 試用終了前後の確認は別に記録する。

## まだ確かめていないこと

- [ ] パスワードの再設定のメールが届くこと（Resend からのテストメールは 2026-12-24 に届いた）
- [ ] 上の「本物の Auth0 で」の確認（アカウントの削除は 2026-12-24 に確認済み）

## メールと Auth0 の試用終了に備えた確認

2027年1月中旬の試用終了前と終了直後に、下表を上から確認する。**次はリポジトリ上の設定。稼働中の値は未照合**。変更する前にダッシュボードで照合し、次の情報を控える。

- Branding > Email Provider の種類と差出人（想定は Resend、`no-reply@tk.st`）。`tk.st` 限定の送信専用キーを安全な保管先から復元できることも確認する。
- Actions > Library のデプロイ済みの版と、Actions > Triggers の適用順。`post-login` は [auth0-action.js](auth0-action.js)、`password-reset-post-challenge` は [auth0-reset-action.js](auth0-reset-action.js) と照合する。
- [wrangler.toml](wrangler.toml) の `PASSKEY_ADD` と `PASSWORD_GUARD` はともに `"true"`。本番の値と変更時刻も控える。

| 本物の Auth0 で行う確認 | 終了前 | 終了直後 | 復旧後 |
| --- | --- | --- | --- |
| post-login が方法を判別し、確認済みパスキーで入れる。パスワードがオフならパスワードだけでは入れない | 未確認 | 未確認 | — |
| 再設定メールが届き、リンク先でパスワードを変更できる | 未確認 | 未確認 | — |
| 新規登録の OTP が届き、登録を完了できる | 未確認 | 未確認 | — |
| password-reset-post-challenge で `/#account=new-password` へ戻る | 未確認 | 未確認 | — |
| パスキーを追加できる（上の実機一覧。YubiKey・スマホの QR・この端末）。新旧の鍵で入れる | 未確認 | 未確認 | — |

各欄には日時と結果を記す。復旧時は対象・切戻し日時・残課題も記す。秘密値、個人情報、コード、トークン、ログの原文は残さない。

### 異常時の切り分けと復旧

1. 最初に Worker の `via_missing` と post-login の実行状況を調べる。方法が分からないとパスワードの制限が効かず、確認済みのパスキーでも認証アプリ未登録ならメール確認が必要になる。メールも止まると入れない人には、利用できる連携済みの方法を案内する。両 Action はそれぞれ正常だった版・トリガー・順序に戻す。再設定後の案内だけが止まった場合は既定の `/#account=sign-in` から続行できるかも確認する。
2. Auth0 の送信ログと Resend の日次・月次残量を調べる。元のプロバイダー・差出人・認証情報を復元する。試用終了で戻せない場合は再設定・登録用に限り組み込み送信で一時復旧し、両方の到着を確認する。Worker が直接送る本人確認コードは別に試す。有料契約は本人が判断する。
3. Action 停止時に `PASSWORD_GUARD` は自動で変えない。`"false"` にすると全員の制限が外れ、メール確認は残り、パスキー用コードの発行・再作成とパスワードがオフのときの復旧経路が使えなくなる。緊急時は本人が影響と復帰条件を確認してから変更し、Action 復旧後に元の値に戻す。
4. 復旧後は表の全項目と日英の表示、リカバリーコードの発行・再作成を確認する。Branding を変更する場合も事前にロゴ・色・角丸・対象の文言を控え、問題があれば項目ごとに戻す。

2026-12-30 に手元の模擬試験で、方法の欠落・メール拒否・認証アプリの有無・緊急設定と復帰を確認した。再実行はリポジトリ直下で `node --test --test-name-pattern "Auth0 試用終了" .github/scripts/test-accounts.mjs`。

## 規約

`/terms/`・`/privacy/`（日本語が正本）および `/terms/en/`・`/privacy/en/`（英語参考訳）。保存する項目・期間・送り先を変えたら、日英の両方も直す。作成した人が同意した版は、`users.created_at` とページの制定日・改定日から分かるので、別には記録しない。

## 試験

```bash
cd workers && npm ci && cd ..
node --test .github/scripts/test-accounts.mjs
```
