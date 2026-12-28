> [runbook.md](../runbook.md) の一部。索引から辿る。

## ライブ視聴の確認手順

ライブ視聴の確認は 2 段に分かれる。**①は実 mirakc と実チューナーが要り、中継がチューナーを取り、要求を閉じると解放するところを見る。** ②は mirakc が要らず、ブラウザ側の配線だけを見る。

②が見るのは、中継の実再生、失敗の表示、チャンネル切替と画面遷移で中継の要求を閉じることである。

### ① 実再生とチューナーの解放（実 mirakc が必要）

実 mirakc と実チューナーでライブ再生を始め、タブを閉じたあとにチューナーが解放されるところまでを確かめる。前提はライブ視聴を有効にしてあることだけで、ffmpeg は要らない。

前提の設定は `live.enabled: true` で、[config.example.yml](../../config.example.yml) の `live:` 節に書いてある。

**`live.enabled` が false（既定）だと、そもそもライブに辿り着けない。** その場合は主ナビに「ライブ」が出ず、`/live` を直接開くと「この環境ではライブ視聴が無効です」になる。`config.compose.yml` の `live:` 節も `enabled: false` である。設定が効いているかは `curl -s http://localhost:40773/api/capabilities` の `live` が `true` かで確かめられる。

```sh
# config.compose.yml の live.enabled を true にしてから
docker compose restart rokuban
```

手順は次の 4 つである。実配信での一時停止確認（手順 4）は未実施である。

1. ブラウザで `/live` を開き、チャンネルを選ぶ。この時点ではまだ何も始まらない（選択と視聴開始は分離してある）。「再生」ボタンを押してプレイヤーを出し、プレイヤーの再生を押すと再生が始まる。
2. 別ターミナルで、mirakc のチューナーの利用者を見る。再生中は、そのチャンネルを受けているチューナーの `users` に中継の要求が載る。

   ```sh
   curl -s "$MIRAKC_URL/api/tuners" | jq '.[] | {name, isAvailable, users}'
   ```

3. ブラウザのタブを閉じる（または別チャンネルへ切り替える）。中継の要求が閉じると mirakc への接続も閉じ、`users` からその要求が消える。
4. 実配信で一時停止しても誤ってエラーにならないことを確認する（未実施）。詳細は「一時停止の確認」に書いた。

チャンネルを替えた直後の要求は、503 になりうる。mirakc は閉じたストリームのチューナーを非同期に解放するので、前のチャンネルの解放を待つ間は新しいストリームを開けない（[api/media/live.md](../api/media/live.md) §失敗）。画面には「チューナー不足」と、30 秒待つ案内が出る。

#### 一時停止の確認

実配信で一時停止してもエラー画面にならないことは、確認できていない（未実施）。一度でも再生が始まった後の一時停止中は、失敗と見なさないようにしてある。

停滞は再生位置の進み方で観測する。再生前と一時停止中は位置が進まないのが正常なので、猶予を数えない。実配信での確認は未実施である。e2e は合成 TS を実時間で配るだけで、実配信の中継とは挙動が異なる可能性がある。

実機で再生し、一時停止して 30 秒放置し、エラー画面が出ないことを見る。再開して再生が続くことも見る。

<details>
<summary>根拠</summary>

- 一時停止中を停滞と見なさない分岐: `paused`、`observeStall`、`live-player.test.tsx`
- 分岐を jsdom が測る: `live-player.test.tsx`

</details>

#### 音声（二重音声の主 / 副）の確認（実放送が必要）

二重音声の主 / 副が正しく分かれて聞こえることは、二重音声の放送でしか確かめられない。

ブラウザ側の切替は、合成の TS で `node e2e/run.mjs --scripts live-audio,recording-audio` が見る。録画の判定は、音声 2 本と二重音声の両方を見る。

実放送で分かっていることと、まだ確かめていないことは次のとおり。

- 確かめた: 2026-12-28 に、NHK総合1・高松の二か国語の番組（2026-10-17 19:00〜19:30）の録画を原本 TS のまま実 Chrome で再生し、主音声から副音声へ替わることを耳で確かめた。替わるまでに待ちがあったのは、選んだ音声が先読みの後から効く実装だったためである。待ちを無くした後の実装では、実放送を聴いていない
- 確かめた: 2026-10-06 に調べた地上波の NHK の録画 1 本では、番組名に二か国語の印があり、音声は 2 本だった
- 未確認: 上の 2026-10-17 の番組の、音声の本数と `componentType`
- 未確認: 1 本の音声の中に主と副が入った実放送（`componentType` が 2）。まだ見つかっていない

実放送では、番組表で「二か国語」「副音声」の番組を選んで次を確かめる。

1. 標準と主音声で、主だけが両耳から聞こえる
2. 副音声で、副だけが両耳から聞こえる
3. 副音声を聴いてから標準へ戻しても止まらない
4. 録画の再生でも同じように選び、選んでから 1 秒ほどで替わる

番組名・放送局・手順を issue に残す。BS と地上波の両方があれば両方を見る。

### ② ブラウザ側の配線（mirakc 不要）

mirakc を使わずに、ブラウザ側の配線を Playwright の e2e で確かめる。中継の要求はスクリプトが立てる Node のサーバーへ向け直すので、streamer 側でライブ視聴を有効にする必要は無い。

e2e のスクリプトは `web/e2e/live.mjs` である。

**jsdom で測れない領域は、実装より先に判定手段を作る。** この ② はその教訓の実例である（docs/workflow.md §テスト）。

#### 差し替えるもの

e2e は、サーバーの応答の一部を Playwright の route で差し替え、実サーバーの設定に依存しないようにしてある。サーバーは「サービス一覧を返す」以外の実仕事をしない。

中継（`/live/stream`）は、スクリプトの Node のサーバーへ向け直す。このサーバーは合成 TS を実時間の速度で配る。判定ごとに、最後まで配って閉じるか、途中で切るか、503 を返すかを切り替える。要求が閉じたかも、このサーバーで数える。

`GET /api/capabilities` も差し替えている。立てていないサーバーだと画面が「無効です」になって、判定が全滅するためである。

番組の軸と「最初から」の判定は、API をすべて差し替える。録画の原本 TS は、ffmpeg が作る 30 秒の TS を Range に応じて返す。

#### サービス ID の渡し方

e2e に渡すチャンネルは、SI の serviceId で指定する。ページ URL が使う合成 id への変換は、スクリプトが起動時に引く。ネットワーク ID が投入した行と食い違うと、ページ遷移の前に例外で落ちる。

`E2E_LIVE_SERVICE_A` / `_B` に渡すのは SI の `serviceId`（下の投入例なら 9001 / 9002）である。中継の URL に載るのも SI の `(network_id, service_id)` そのものなので、そちら側の読み替えは要らない。一方 `/live` のページ URL は他画面と同じ `?service=<Service.id>`（合成 id）を使う。スクリプトは起動時に `GET /api/sites/{site}/services` から対応する `Service.id` を引く。

**`E2E_LIVE_NETWORK_ID`（既定 `1`）は投入した行の `network_id` と揃える。** ここが食い違うと、合成 id を引く処理が一致するサービスを見つけられない。その結果、`page.goto` の前に例外で落ちる（`E2E_LIVE_NETWORK_ID=2` で実測。exit 1）。`E2E_LIVE_SITE` を間違えた場合も、同じ処理が 404 を名指しして落ちる。

⓪ はさらに、選ばれたチャンネルそのものを assert する。チャンネル一覧の現在位置の印がちょうど 1 件で、その遷移先に要求した `Service.id` が載っていることを見る。引く関数は「投入した行が見つかるか」までしか見ない。この assert が無いと、要求件数の判定だけは通り続けて「要求した id が実際に選ばれた」という主張が抜け落ちる。

⓪ が直開きするのは B（`E2E_LIVE_SERVICE_B`）である。既定のフォールバック先（番組を持つ先頭）は、この投入例では A になる。要求先が既定と同じだと、この assert は「要求が反映された」と「一致に失敗して既定に落ちた」を区別できない。A で判定していたときの実測では、初期チャンネルの選択を `serviceId` 一致に変異させても ⓪ が緑のまま通った。B に変えると同じ変異で落ちる（印が 2 件になり遷移先も違う）。

<details>
<summary>根拠</summary>

- スクリプトが合成 id を引く: `resolveServiceId`
- 一致を見る assert: `aria-current="page"`、`href`
- 変異で落ちる確認: `pickInitialService`

</details>

#### 準備と実行

e2e には、EPG プロジェクションに最低 2 つのチャンネルが要る。mirakc からの実同期でも、直接 INSERT でも足りる。初回のみ準備し、そのあとビルドして e2e を回す。

準備（初回のみ）は次の INSERT である。

```sh
# EPG プロジェクションに最低 2 つのチャンネルが要る。mirakc からの実同期でも、
# 以下のような直接 INSERT でも足りる（`has_programs` は epg_programs の
# 存在から導出されるので番組行も入れる）
psql "$DATABASE_URL" -c "
INSERT INTO epg_services (site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel, has_logo_data)
VALUES ('default', 1, 9001, 1, 0, 1, 'E2E チャンネル A', 'GR', '13', false),
       ('default', 1, 9002, 1, 0, 2, 'E2E チャンネル B', 'GR', '15', false);
INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at, name, description)
VALUES ('default', 900101, 1, 9001, 1, now() - interval '5 minutes', 3600000, now() + interval '55 minutes', 'テスト番組 A', ''),
       ('default', 900201, 1, 9002, 1, now() - interval '5 minutes', 3600000, now() + interval '55 minutes', 'テスト番組 B', '');
"
```

実行は次の通り。

```sh
cd web && pnpm build
go build -o /tmp/rokuban ./cmd/rokuban
/tmp/rokuban server --roles api --config dev.local.yml &
E2E_LIVE_NETWORK_ID=1 E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node web/e2e/live.mjs
```

判定は実 Chrome（`channel: 'chrome'`）で回す。player は MPEG-2 を H.264 へ変換して MSE に渡すが、Playwright 同梱の Chromium は H.264 を再生できないためである。映像を再生しない ⓪ だけは、同梱の Chromium で回す。

```sh
pnpm exec playwright install chromium
```

初回の実行で、ffmpeg が合成 TS を作って `os.tmpdir()` に置く。2 回目からはそれを使い、作り直すときはファイルを消す。ffmpeg と実 Chrome が無い環境では、判定を飛ばさずに失敗する。

#### 判定

判定は次の通りである。詳細はスクリプト冒頭のコメントにある。

- ⓪ 選択と視聴開始の分離: `/live?service=<Service.id>` を開いた直後は、中継の要求が 0 件である。「再生」を押して初めて要求が出る。選択プレビューは面全体で押せる（幅 600px 以上で、角を押しても要求が出る）。要求した `Service.id` が実際に選ばれたことも見る（上の「サービス ID の渡し方」）
- A 再生: 中継の映像が実際に進み、操作バーの「先読みN秒」が数値になる
- B1 応答の終わり: 中継の応答が最後まで届いて終わると、失敗として扱い、エラーと「再読み込み」を出す
- B2 途中の切断: 応答が途中で切れても同じエラーを出す。再読み込みの後にプレイヤーの再生を押すと、再生が進む
- C 503: 容量のエラーと応答本文を出す。再読み込みで中継を取り直す
- D チャンネルの切替: 旧チャンネルの中継の要求が閉じる。新しいチャンネルの要求は、「再生」を押すまで出ない
- E 遷移: 番組表へのリンクで画面を離れると、中継の要求が閉じる
- 番組の軸と「最初から」: 番組の軸、チャンネル行、「最初から」と「ライブへ戻る」、遅れて始まった録画、予定終了の超過、EPG の無いライブを見る。「最初から」でライブの中継の要求が閉じ、「ライブへ戻る」で新しく開く
- フレーム: マウスで操作してポインタを外すと、4.5 秒後にバーが隠れる。スマホで映像を 2 回タップしても、ライブは止まらない

実装を壊して落ちることを、次の変異で確かめた。

- 選択プレビューで、中央の小さなボタンだけを押せる形に戻すと、⓪ の幅の判定で落ちる
- チャンネルを替えたときに再生中の状態を戻さないと、D の「再生」を押す前の判定で落ちる
- 「ライブへ戻る」で何もしないと、番組の軸の判定で落ちる（中継が新しく開かない）
- 再読み込みでプレイヤーを作り直さないと、B2 と C で落ちる
- 操作バーを隠すまでの時間を延ばすと、フレームの判定で落ちる。タッチの分岐を外すと、2 回のタップでライブが止まって落ちる

effect の cleanup から player の破棄と `<video>` の `src` の解除を外しても、D・E と「最初から」の判定は落ちなかった。外しても中継の要求は閉じた（どこで閉じたかは未調査）。cleanup で player を破棄することは、`live-player.test.tsx` の「StrictMode でも player は effect の cleanup で 1 回だけ破棄される」が見る。遅れて始まった録画からライブへ戻る判定は、変異で確かめていない。

<details>
<summary>根拠</summary>

- 選択と視聴開始の分離: `page.route`、`page.goto`
- 2 件付く失敗の仕方の固定: `aria-current="page"`、`href`、`serviceId`、`pages/live.test.tsx`
- 中継の要求が閉じたかを数える: `relay.requests`

</details>

#### 音声の切替（`web/e2e/live-audio.mjs`。サーバーも DB も不要）

音声の主 / 副の切替は、サーバーも DB も使わず、ビルドしたフロントエンドだけで確かめられる。

`pnpm preview` だけで回る。`/api/**` は route で差し替え、中継はスクリプトの Node のサーバーが配る。合成 TS は MPEG-2 の映像と AAC の音声 2 本で、1 本目が 440Hz、2 本目が 880Hz である。中継は途中で 2 度配信を止め、再生を途切れさせる。その後で主 → 副 → 標準 → 主と選ぶ。

実 Chrome の WebAudio で聞こえている音を測り、選択肢を押してから 1 秒以内に選んだ音だけになることを見る。前の音へ戻らないこと、音も映像も途切れないこと、中継の要求が増えないことも見る。

```sh
cd web && pnpm build
pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
```

変異で落ちることを確かめてある。player への音声の適用（`applyTsAudio`）を何もしない形にすると、副を選んでも 880Hz にならず、① で落ちる。

先読みの後から替わる player（変更前の同梱版）に差し替えると、副と標準で 2.9〜3.2 秒かかり、① で落ちる。いまの player から、途切れた後に今の位置へシークし直す処理だけを外すと、1.7 秒かかって ① で落ちる（どちらも Chromium 158 で確認）。

二重音声（1 本の音声の中の主 / 副）の切替と、先読みがたまった録画の切替は、`recording-audio` が見る（[web/e2e/checks/playback.md](../../web/e2e/checks/playback.md) §録画の音声切替）。

### CI での扱い

①と、②のライブ視聴の判定は、CI では回さずにローカルの受け入れ確認として手で回す。音声の切替の判定は、ライブと録画のどちらも CI で回る。

①は実 mirakc・実チューナーが要る。`web/e2e/live.mjs` は実サーバーと DB に投入した行に依存するので、`// e2e-needs: db-state` を宣言して CI の対象から外れる。`web/e2e/live-audio.mjs` と `web/e2e/recording-audio.mjs` はサーバーも DB も使わないので、要件を宣言せず、CI の browser-e2e で回る。

### 旧版からの更新

ライブ HLS を撤去した版へ更新する前に、設定のライブの節を、有効にするかとチューナーの優先度の 2 つだけにする。設定は厳密に読むので、廃止したキーを残したまま新しい版を起動すると、全ロールで設定の読み込みが失敗する。

`live:` 節に残すのは `enabled` と `tuner_priority` である。廃止したキーは `ffmpeg`・`ffprobe`・`captions`・`segment_dir`・`max_sessions`・`idle_timeout`・`hwaccel`・`input_extra_args`・`profiles` である。

k8s の自前の manifest では、site のライブ streamer から `live.segment_dir` の tmpfs を外す。ライブの streamer は ffmpeg を使わないので、公式イメージで動く（[operations/k8s-streamer.md](../operations/k8s-streamer.md) §5「streamer のスケール」）。

メトリクスの `rokuban_live_*` は無くなる。これを読むダッシュボードやアラートは消す。チューナーの使用は mirakc の `GET /api/tuners` で見る。
