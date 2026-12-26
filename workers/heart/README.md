# tk-st-heart

トップページの下の帯のハートに、本人の Pixel Watch の最新の心拍数を出すための Worker。
`GET https://tk.st/heart/api/latest` が `{ "bpm": 72 }` を返す。取れないときは `{ "bpm": null }` で（Google の失敗のときだけ HTTP 503）、画面はグレーのハートと「-」になる。

- 時計 → スマホの Google Health アプリ → Google の順に同期された値を、Google Health API で読む。同期はおよそ15分ごとなので、今この瞬間の値ではない。
- `HEART_MAX_AGE_MINUTES`（60分）より前に測った値は「取れない」とみなす。
- 健康の情報なので、返すのは数字1つだけ。測った時刻は返さない。DB は持たず、値はログにも書かない（Cloudflare の控えに60秒だけ残る）。
- 止めるときは `HEART_ENABLED` を `"false"` にして公開する。Google の許可そのものを消すときは、Google アカウントの「サードパーティ製のアプリとサービス」から外す。

## 初回の準備（本人がする）

1. **Google Cloud**: https://console.cloud.google.com/auth/overview/personal （自分専用の Personal mode）で、種類は Web application、
   Authorized redirect URIs は `https://developers.google.com/oauthplayground` にして作る。Client ID と Client secret を控える（secret は閉じると二度と見られない）。
   Personal mode は作った本人の Google アカウントだけが使え、審査が要らず、許可が7日で切れない。あとから種類を変えられない。
2. **API**: 同じプロジェクトの API Library で「Google Health API」を有効にする。
3. **許可**: https://developers.google.com/oauthplayground/ の右上の歯車で「Use your own OAuth credentials」に1の ID と secret を入れる。
   Step 1 の入力欄に `https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly` を入れて許可し、Step 2 で refresh token を受け取る。
   Step 3 で次の URI を GET すると、この Worker と同じ聞き方で、心拍数（`beatsPerMinute`）と測った時刻（`physicalTime`。UTC）が読めるかをその場で確かめられる。日付は前日ごろにする。
   `https://health.googleapis.com/v4/users/me/dataTypes/heart-rate/dataPoints?pageSize=1&dataSourceFamily=users/me/dataSourceFamilies/google-wearables&filter=heart_rate.sample_time.physical_time >= "2026-12-25T00:00:00Z"`
4. **Worker**: `deploy-worker.yml` で `heart` を出し、Cloudflare の Workers & Pages → tk-st-heart → Settings → Variables and Secrets に、
   種類 Secret で `HEALTH_CLIENT_ID`・`HEALTH_CLIENT_SECRET`・`HEALTH_REFRESH_TOKEN` を入れる。

Worker のログに `token 400 invalid_grant` が出たら、許可が切れている。3をやり直して `HEALTH_REFRESH_TOKEN` を入れ替える。

試験: `node --test .github/scripts/test-heart.mjs`

## 仕様（公式）

- https://developers.google.com/health/reference/rest/v4/users.dataTypes.dataPoints/list
- https://developers.google.com/health/codelabs/make-your-first-api-call-using-oauth2-playground
- https://support.google.com/cloud/answer/15549945 （Personal mode）
