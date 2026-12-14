# 依存関係の更新・脆弱性監視

`dependency-watch.yml` が毎日09:17 JSTに監視し、`dependabot.yml` が毎週月曜に更新PRを作る。
GitHub Actionsの定期実行は遅れることがある。既定ブランチへ取り込むと有効になる。
手動確認はActionsの **Dependency Security Watch → Run workflow**。

## 監視範囲

| 対象 | 毎日の照合 | 更新候補 |
| --- | --- | --- |
| Node.js | `.node-version` と公式リリース一覧を比較。同じメジャーの更新、途中のセキュリティ修正、サポート終了90日前・終了済みを検出。4か所のenginesとの整合も確認 | Issueで通知。メジャー移行先は人が決める |
| npm 4か所 | `package-lock.json` の直接・間接・開発・OS別依存をOSVへ照合 | Dependabotの週次PR。自動マージの対象（workers・.github/scripts）と人が判断する場所（magi-app・reverse-recaptcha）で設定を分け、それぞれminor/patchをまとめ、majorは個別 |
| 同梱ライブラリ | `assets/vendor/SOURCES.json` のパッケージ名と版、MAGIアプリに写した `magi-app/www/vendor/SOURCES.json`（Readability）と `magi-app/www/vendor/pdfjs/SOURCES.json`（pdfjs-dist）をOSVへ照合 | Issueから従来の取り込みスクリプトで対応 |
| 固定Python依存 | `search-reading-requirements.txt`（読みの生成）と `x-post-requirements.txt`（日刊・X 投稿の Pillow）の固定した版をOSVへ照合 | Dependabotの週次PR（wheelのhashもレビュー） |
| GitHub Actions | GitHubのDependabotの警告を読んでIssueに足す | 週次PR |
| Android Gradle | `build.gradle` の直接の依存と、Capacitor の Android 本体が `variables.gradle` の版で読む依存（androidx の activity・core・fragment・webkit。Cordova は Capacitor 9 から APK に入らないので外した）を OSV の Maven で照合（GitHub の依存グラフは Groovy の build.gradle を読まず、Maven は0件だったため。2026-12-06） | 週次PR。実機・ビルドの確認が必要 |

照合だけなのでnpm install・依存のスクリプト・ビルド・有料AI呼び出しは実行しない。
OSVへ送るのはパッケージ名と版だけ。GitHub tokenやソースコードは送らない。
ネットワーク・応答形式・ファイルの解析に失敗したときは、検査エラーをIssueに残してActionsも失敗させる。
PRではネットワークなしの監視器テストだけを行い、Issue書き込み権限のあるジョブは実行しない。

## 通知とGitHub設定

対応候補または検査エラーがあると、`外部の部品の安全点検` というIssueを1件作る。
内容に変化があったときだけ本文とコメントを更新し、同じ指摘で毎日通知しない。
全検査が成功して対応候補がなくなったら閉じる。未解決のまま手動で閉じると次回は新しいIssueになる。
全件のJSONはActionsのartifactに30日保存し、要約は実行画面にも残す。

GitHubの **Settings → Advanced Security**（画面によっては **Code security**）で
Dependency graph・Dependabot alerts・Dependabot security updatesも有効にする。
これらの有効化は設定ファイルだけでは保証できない。security updatesを有効にすると、週次の版更新とは別に
既知の脆弱性の修正PRが作られる。通知先・メール配信はGitHubのWatch/Notifications設定に従う。
GitHub の通知メールは英語だけなので、日本語の知らせだけを受けるよう、本人は次のように設定している（2026-12-06）。
リポジトリの Watch は Custom の Issues だけ（Dependabot の PR のメールは来ない）、Settings → Notifications の Dependabot alerts のメールは切る。
届くのは日本語の Issue 3件（「外部の部品の安全点検」「外部の部品の更新: 確認が必要なもの」「自動チェックの状態」）の更新だけになる。
Dependabot の警告のメールを切っても、警告は次のように日本語の Issue に出る（どれも最大1日遅れる）。
- npm 4か所・同梱ライブラリ・固定 Python 依存・Android の直接の依存・Node.js は、dependency-watch が OSV へ照合して Issue「外部の部品の安全点検」に出す。
- それ以外（GitHub Actions など）は、dependency-watch が GitHub の Dependabot の警告の一覧を読み、同じ Issue に足す（2026-12-06）。
  修正版が無い・Dependabot が上げられないため PR にならない警告も、ここで拾う。npm・pip の警告は OSV の照合と重なるので足さない。
  Actions の GITHUB_TOKEN では警告を読めない（`security-events: read` を付けても 403 になることを 2026-12-06 に確かめた）。
  そのため、リポジトリ Secret `DEPENDABOT_ALERTS_TOKEN`（有効期限なし）で読む。Actions の毎日の照合では、Secret が無い・読めないときは検査エラーとして Issue に出し、Actions も失敗させる（黙って監視が外れないように。手元で動かすときは token が無ければ読まない）。
- 見張りの見張り（`automation-watch.yml`）は自分が止まったことを書けないので、dependency-watch が毎日その定期実行を見て、2日と3時間より古い・失敗・無効なら同じ Issue に出す（相互の見張り）。判定は automation-watch 自身の `judge` を使い、作ったばかりで最初の定期実行が来ていないものと、失敗の後に main での手動実行が成功したものは問題にしない。両方が同時に止まったときは、どの Issue も更新されない。GitHub の Settings → Notifications → Actions で「失敗した workflow だけ」のメール（英語）を残しておけば、それも拾える。

`DEPENDABOT_ALERTS_TOKEN` の作り方（本人が行う。期限が切れたら作り直す）:

1. GitHub の Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token。
2. Repository access は Only select repositories で `tk33r1/st` だけ。Permissions は Repository permissions の **Dependabot alerts: Read-only** だけ（ほかは付けない）。
3. 作った値を `gh secret set DEPENDABOT_ALERTS_TOKEN --repo tk33r1/st` に貼る（または Settings → Secrets and variables → Actions）。

本人がすることは、Issue が届いたら Claude に「部品のお知らせを片付けて」と伝えることだけ（2026-12-06 本人の希望。各 Issue の冒頭にも書いてある）。
本人へは「依存」「Issue」の語を使わず、「外部の部品」「お知らせ」と言う（2026-12-14 本人の指摘。通知の題名と本文も同じ）。
Claude は各項目を調べ、版を上げて検査を通してマージする。APK に入るものは APK を作るところまで進め、配布だけ本人に確かめる。
**リスクの低い更新は、本人に確認せずに取り込んで、後で結果だけ伝える**（2026-12-14 本人の指示「リスク低いのであれば私にいちいち確認取らなくても良い」）。
お知らせが届いたときも、本人の依頼を待たずに片付けてよい。本人に先に確かめるのは次の場合だけ。
- APK を配布するとき（使う人の端末に届くため）
- 有料の API を使って確かめるとき（費用がかかるため）
- データの削除など、元に戻せない操作をするとき
- 検査が通らない、または使う人から見える動き・対応する端末（Android の版など）が変わるなど、取り込むかどうかに判断が要るとき
修正版が無いものは、使っている機能が影響を受けるかを調べて結果を Issue に残し、修正版が出たら直す。
Workerの自動デプロイは行わない。

## 自動マージ

`dependency-automerge.yml` が、MAGI Chat Gate・Dependency Update Check が Dependabot の PR か候補（`workflow_dispatch`）で終わった直後（`workflow_run`）と、毎時の定期実行で、Dependabot の PR を調べ、次の**すべて**を満たすものだけを main に入れる（2026-11-05 本人承認）。定期実行は6〜7.5時間遅れることがあるので、検査の完了で進める（遅れの間に bot のコミットで main が進み、候補を作り直すのを減らす）。`workflow_run` でも動くのは main の workflow とスクリプトで、PR のコードは実行しない。

1. Dependabot が作った PR で、コミットもすべて Dependabot のもの。
2. 変わったのが `workers/`・`.github/scripts/` の `package.json`・`package-lock.json` だけ。
   `game/reverse-recaptcha/`・`magi-app/` は開発用の依存でも対象外（2026-12-06 のレビューで変更）。Vite の modulepreload のポリフィルや Tailwind の preflight はサイトに出すファイルに入り、Capacitor・Readability は APK に入るため。
3. `package.json` は `devDependencies` だけが変わり、lockfile で変わった項目はすべて `dev: true`（`devOptional` は本番側にも入りうるので対象外）。
4. `package.json` で直接指定した依存（lockfile 直下の項目）の版の上がり方が patch か minor（0.x は minor も、0.0.x は patch もメジャー扱い）。版が下がる・プレリリース・複合の範囲（`||` やスペース区切り）・`^` や `~` の付け外しは対象外。
   間接の依存は版の形では止めない（wrangler の miniflare は安定版でも毎回 `-beta` を付けて出るので、問うと workers の PR が1件も入らない。2026-12-06、PR #76 で判明）。間接の依存は 3・5〜7（開発用・公開から7日・公式の取得元とハッシュ・2つの検査）で守る。
5. lockfile で変わった版（間接依存を含む）が、すべて公開から7日以上たっている（`RELEASE_AGE_DAYS`。公開日は deps.dev で調べ、送るのは名前と版だけ。まだ索引に無い版は新しすぎるとみなす）。取る場所（`resolved`）は npm の公式の置き場で、ハッシュ（`integrity`）があること。
   workers の wrangler は `search-boost.yml`（毎日）と Worker の公開で Cloudflare の token と一緒に動くため、乗っ取られた版（npm のワームのように patch で出る）が見つかって取り下げられるまで待つ（2026-12-06 のレビューで追加）。`dependabot.yml` の `cooldown`（7日）も同じ狙いで、版の更新 PR は公開から7日たってから作られる（脆弱性の修正 PR には効かない）。
6. PR の検査（pull_request の実行）がすべて成功。MAGI Chat Gate と `dependency-update-check.yml`（reverse-recaptcha のビルド・全 Worker のバンドル・各所の `npm ci`）は必須で、skipped を合格にしない。
7. **いまの main に PR を合わせた候補のコミットでも、同じ2つの検査が成功**。PR の検査は PR を作ったときの古い main に対する結果なので、それだけでは入れない。

7 の進め方（1回の実行で1段ずつ進む）:

- 5 を満たした PR があり、進めている候補が無ければ、いまの main に PR をマージした候補をブランチ `automerge/<PR番号>` に作り、2つの検査をその SHA で `workflow_dispatch` する（GITHUB_TOKEN の push は workflow を起こさないため）。
- 次の実行で、候補の検査が成功し、main がまだ候補の親のままなら、main を候補へ早送りする（候補はマージコミットなので PR はマージ済みになる。PR と候補のブランチは消す）。
  Pages は同じ SHA の Gate の成功を待つが、候補で流した dispatch の実行がそれに当たるので、改めて Gate を起動しない。
- main が先に進んでいたら（bot の日刊などで毎日7件前後進む）、候補を消して、いまの main で作り直す。検査が1時間以内に終わり、その間に main が動かなければ次の実行で入る。
- 候補の検査が失敗したら、PR が更新されるまで候補を残し、作り直さない（bot のコミットのたびに検査し直さない）。必須の検査が6時間たってもそろわない・終わらないときも止まったとみなす。どちらも Issue に出す。
- 確かめた失敗は、ほかの検査を待たずに先に扱う（片方が失敗していれば、もう片方の記録が無くても Issue に出す）。

サイト・APK に入る依存とそれを作る道具、メジャー更新、GitHub Actions・Android・pip・同梱ライブラリ・Node.js は人が判断する。
対象外の PR と、対象なのに検査が失敗・停止した PR は、日本語の Issue「外部の部品の更新: 確認が必要なもの」1件にまとめる（何の更新か・理由・お願いを、技術に詳しくない人にも分かる定型文で書き、判定の詳細と作業の目安は「技術的な詳細」に分ける）。
中身が変わったときだけ本文を直し、追加・解消をコメントして通知する。判断が要る PR が無くなったら閉じる。
判定と Issue の本文だけを見るには Actions の **Dependency Auto-merge → Run workflow** で `dry-run` を選ぶ（手元では `GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=tk33r1/st node .github/scripts/dependency-automerge.mjs --dry-run`）。
Dependabot の npm のまとめ方（`groups`）は開発用と本番用を分けてある。混ぜると対象外になるので、同じ PR にまとめない。
外部の作者の GitHub Actions（`cicirello/generate-sitemap` など）は、タグを動かされても中身が変わらないようコミットの SHA に固定し、版をコメントに書いている（Dependabot は SHA とコメントを一緒に上げる）。GitHub の `actions/*` はタグのまま。
Worker の開発用の依存（wrangler とその esbuild）は自動で入る。wrangler はバンドルに小さな補助コードを足すので、Worker を手で公開するときは、前回の公開から wrangler が上がっていないかも気にする。

## 対象の範囲と完了条件（2026-12-06）

脆弱性の確認と自動更新の対象は、このリポジトリ（tk.st）だけ。Umbrel（自宅のサーバー）は対象外にした。
旧設計書（`security-watch/`。Umbrel 上の見張り・Cloudflare Access・Tunnel・Web Push・画面）は、本人が「複雑すぎる」「tk.st に立ち返れ」と判断したので、実装と設計書ごと削除した。
Umbrel は、本人がときどき Umbrel の画面を開き、OS の更新とアプリの更新が無いかを見て、あれば当てる。

この範囲での完了条件:

- 毎日: `dependency-watch.yml` が日次照合の対象を照合し、対応が要るものを Issue「外部の部品の安全点検」に出す。
- 毎週と随時: Dependabot が版の更新 PR と脆弱性の修正 PR を作る。
- 検査の完了時と毎時: `dependency-automerge.yml` が上の条件の PR を main に入れ、それ以外を Issue「外部の部品の更新: 確認が必要なもの」に出す。
- 毎日: `automation-watch.yml` が、これらの定期実行が失敗・停止していないかを固定の Issue「自動チェックの状態」に出す（遅れを見込んで少なくとも12時間は待つ。失敗の後に main での手動実行が成功していれば直ったとみなす）。dependency-watch が逆に automation-watch を見る。
- 本人がすることは、この3つの日本語の Issue が届いたら Claude に「直して」と伝えることだけ。

## 更新手順

1. Node.jsは同じメジャーの最新版を確認し、`.node-version`、4か所の`package.json`と`package-lock.json`の
   `engines.node`をそろえる。Cloudflare Pagesに`NODE_VERSION`を設定していればそちらも合わせる。
   開発PCのNode.jsも別途更新して`node --version`を確認する。
2. npmのPRは変更先に応じた構文・ビルド・動作確認を行う。MAGIの依存更新で画面の版番号を勝手に上げない。
   Capacitorの関連パッケージは互換性を確認し、APKを配る場合は既存のリリース手順に従う。
3. 同梱ライブラリは`.github/scripts/vendor/fetch-vendor.js`の`LIBS`を更新して取り込み、
   SOURCES・CSP用パッチ・利用側のパスとキャッシュ版を一緒に確認する。取り込み後に`--check`も通す。
   ReadabilityはMAGIアプリの取り込み手順に従う。pdfjs-distは `assets/vendor/` を上げたあと、MAGIアプリへ写す
   `magi-app/scripts/vendor-pdfjs.cjs`（`VERSION`）も同じ版にして実行し、PWAとAPKにも反映する（片方だけ上げると、もう片方に古い版が残る）。
   公開から7日たっていない修正版を手で入れるときは、アドバイザリと差分を確かめ、修正に要る依存だけを上げる
   （無関係な依存まで最新へ上げない。自動マージが7日待つのと同じ、乗っ取られた版を避けるため）。
4. 再実行して解消を確認する。修正版がないもの・使っていない機能だけのもの・既存の対策が効くものは、
   影響と判断の根拠をIssueへ残す。指摘は自動で無視しない。

## 限界

既知のアドバイザリと版の照合であり、攻撃できることを確認した結果ではない。
OSVに未登録の脆弱性、同梱wasm内部のC/C++ライブラリなどnpmの版と結びつかないもの、
CDNから直接読むライブラリ、OS・ブラウザ・Java・開発PCのインストール状態は対象外。
Androidの依存は `build.gradle` に書いた直接の依存と `variables.gradle` で版を決めるものだけで、間接依存・Capacitorのプラグインが自分で宣言する依存・Gradle本体（gradle-wrapper）は対象外（間接依存まで見るには Gradle の dependency locking で `gradle.lockfile` を作る必要がある）。workflowが実行時に入れる `pip` 本体などの未固定のものも日次照合には含まない。
GitHub Actions内部のNode.jsは`setup-node`とは別なので、Action本体の更新PRも確認する。
Node.jsのチェックは公式メタデータのsecurity印を使い、各CVEの影響を個別評価しない。
公開リポジトリは長期間操作がないと定期workflowが停止することもあるため、Actions画面の稼働状態も確認する。

## ローカル確認

```sh
node --test .github/scripts/dependency-watch.test.mjs .github/scripts/dependency-automerge.test.mjs .github/scripts/automation-watch.test.mjs
node .github/scripts/dependency-watch.mjs
```

後者は公式Node.jsデータとOSVへ通信し、結果を表示するだけでIssueやファイルを変更しない。
検査エラー時は終了コード1、検査成功時は対応候補の有無にかかわらず0。
`DEPENDENCY_REPORT`を指定すると、そのパスへJSONも保存する。

根拠: [Node.js公式リリース一覧](https://nodejs.org/dist/index.json)、
[公式サポート予定](https://github.com/nodejs/Release/blob/main/schedule.json)、
[OSV API](https://google.github.io/osv.dev/post-v1-querybatch/)、
[Dependabot設定](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference)。
