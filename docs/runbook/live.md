> [runbook.md](../runbook.md) の一部。索引から辿る。

## ライブ視聴の確認手順

ライブ視聴の確認は 2 段に分かれる。**①は実 mirakc と実チューナーが要り、中継が実際にチューナーを取り、切断で返すところを見る。** ②は mirakc が要らず、ブラウザ側の配線だけを見る。

②が見るのは、中継の URL 1 本への要求、TS player での実再生と先読みの計器、チャンネル切替とページ離脱での要求の中断である。

### ① 実再生とチューナーの解放（実 mirakc が必要）

実 mirakc と実チューナーでライブ再生を始め、タブを閉じたあとにチューナーが返るところまでを確かめる。前提は、ライブ視聴を有効にしてあることである。

**`live.enabled` が false（既定）だと、そもそもライブに辿り着けない。** 設定は [config.example.yml](../../config.example.yml) の `live:` 節にある。false の場合は主ナビに「ライブ」が出ず、`/live` を直接開くと「この環境ではライブ視聴が無効です」になる。`config.compose.yml` の `live:` 節も `enabled: false` である。設定が効いているかは `curl -s http://localhost:40773/api/capabilities` の `live` が `true` かで確かめられる。

```sh
# config.compose.yml の live.enabled を true にしてから
docker compose restart rokuban
```

手順は次の 4 つである。実配信での一時停止の確認（手順 4）は未実施である。

1. ブラウザで `/live` を開き、チャンネルを選ぶ。この時点ではまだ何も始まらない（選択と視聴開始は分離してある）。「再生」を押すとプレイヤーが出る。操作バーの「再生」を押すと再生が始まり、「ライブ」の印の横に先読みの秒数が出る。
2. 別ターミナルで mirakc のチューナーを見る。再生を始めると、どれかのチューナーの `users` に要求が 1 件増える。

   ```sh
   # MIRAKC_URL は config の mirakcs[].url
   curl -s "$MIRAKC_URL/api/tuners" | jq '.[] | {name, users}'
   ```

3. ブラウザのタブを閉じる（または別チャンネルへ切り替える）。中継の要求が切れると、Rokuban は mirakc への接続を閉じ、`users` から要求が消える。消えるまでの時間は、実チューナーでは未測定である。
4. 実配信で一時停止しても、誤ってエラーにならないことを確認する（未実施）。詳細は「一時停止の確認」に書いた。

チューナー本数が少ない環境で複数チャンネルを再生したときの応答は「チューナーが足りないとき」に書いた。

#### チューナーが足りないとき

mirakc がストリームを開けないと、中継は 503 を返す。画面には「チューナー不足」と、30 秒待つ案内が出る。チャンネルを選ぶだけでは中継の要求は出ず、チューナーを取るのは「再生」を押したチャンネルだけである。

チャンネルを切り替えた直後の 503 は、前のチャンネルのチューナーを mirakc が返す途中の可能性がある。偽のチューナーでは、接続を閉じてから 5 秒以内に次の要求が通った。実チューナーでの時間は未測定である。

<details>
<summary>根拠</summary>

- 偽のチューナーで 5 秒以内に次の要求が通る: `TestLiveStreamReleaseUnderRecording`

</details>

#### 一時停止の確認

実配信で一時停止してもエラー画面にならないことは、確認できていない（未実施）。一度でも再生が始まった後の一時停止中は、失敗と見なさないようにしてある。

停滞は再生位置の進み方で観測する。再生前と一時停止中は位置が進まないのが正常なので、猶予を数えない。実配信での確認は未実施である。e2e のフィクスチャは長さの決まった TS で、実配信の中継とは入力の伸び方が違う。

実機で再生し、一時停止して 30 秒放置し、エラー画面が出ないことを見る。再開して再生が続くことも見る。

<details>
<summary>根拠</summary>

- 一時停止中を停滞と見なさない分岐: `paused`、`observeStall`
- 分岐を jsdom が測る: `use-ts-session.test.tsx`「映像が 12 秒進まなければ（停止中を除く）中立のエラーにする」

</details>

#### 音声（二重音声の主 / 副）の確認（実放送が必要）

二重音声の主 / 副が正しく分かれて聞こえることは、二重音声の放送でしか確かめられない。実放送の音声が想定どおりの形かは未検証である。

ブラウザ側の切替は `node e2e/run.mjs live-audio`（下記 ②）で確かめる。音声 PID が 2 本（440 Hz / 880 Hz）の TS を中継の代わりに返し、標準・主・副の切替で聞こえる周波数が替わることを見る。二重音声（1 本の音声の左右）の切替は、この e2e では見ない。

実放送では、番組表で「二か国語」「副音声」の番組を選んで次を確かめる。

1. 標準と主音声で、主だけが聞こえる
2. 副音声で、副だけが聞こえる
3. 副音声を 15 秒以上聴いてから標準へ戻しても、再生が止まらない

番組名・放送局・手順を issue に残す。BS と地上波の両方があれば両方を見る。

### ② ブラウザ側の配線（mirakc 不要）

mirakc を使わずに、ブラウザ側の配線を Playwright の e2e で確かめる。中継の応答はブラウザ側で差し替えるので、streamer を起動する必要も、ライブ視聴を有効にする必要も無い。

e2e のスクリプトは `web/e2e/live.mjs` である。

**jsdom で測れない領域は、実装より先に判定手段を作る。** この ② はその教訓の実例である（CLAUDE.md「テスト規律」）。

#### 差し替えるもの

e2e は、サーバーの応答の一部を Playwright の route で差し替え、実サーバーの設定に依存しないようにしてある。サーバーは「サービス一覧を返す」以外の実仕事をしない。

差し替えるのは `GET /api/capabilities` と中継（`.../live/stream`）である。capabilities を差し替えないと、ライブ視聴を有効にしていないサーバーでは画面が「無効です」になり、①以降が全滅する。中継には ffmpeg で作った放送 TS を返す。⑧と⑪だけは、要求が閉じたかを数えるため、実時間で流す Node の HTTP サーバーへ向ける。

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
(cd web && pnpm build)
go build -o /tmp/rokuban ./cmd/rokuban
/tmp/rokuban server --roles api --config dev.local.yml &
E2E_LIVE_NETWORK_ID=1 E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node web/e2e/live.mjs
```

ブラウザは初回だけ取得する。③⑦⑪は実 Chrome（`channel: 'chrome'`）で回すので、Google Chrome も入れておく。

```sh
pnpm exec playwright install chromium
```

初回実行は、中継に返す放送 TS（MPEG-2 映像と AAC 音声の 10 秒）を ffmpeg で生成する。生成した TS は `os.tmpdir()` の `rokuban-e2e-live-fixture/` にキャッシュする。作り直すときはこのディレクトリを消す。ffmpeg が無い環境・Chrome が無い環境では、その判定だけを「未測定」として報告し（NG にはしない）、残りは続行する。

#### 再生の入口と中継の要求の判定（⓪・①・⑤・⑧）

⓪①⑤⑧は、bundled Chromium で再生の入口と中継の要求を判定する。映像のデコードは見ない。詳細はスクリプト冒頭のコメントにある。

- ⓪ 選択と視聴開始の分離。`/live?service=<Service.id>` を開いた直後は中継の要求が 0 件である（route の差し替えで観測）。「再生」ボタンを押して初めて要求が飛ぶ。
- ⓪ 併せて、要求した `Service.id` が実際に選ばれたことも見る。チャンネル一覧の現在位置の印がちょうど 1 件で、その遷移先に要求した id が載っていることを確かめる。1 件でなく 2 件付くのは `serviceId` 単独で同定していたときの失敗の仕方で、ユニットテストで固定した。ffmpeg 不要で bundled Chromium だけで測れるため、①以降と異なり、前提が無い環境でも未測定として飛ばさない。
- ⓪' 再生中に別チャンネルへ切り替えただけ（再生は押さない）では、切替先への中継の要求が 0 件である。再生同意の判定を effect に戻す変異でも 0 件のまま通るので、判定そのものはユニットテストが守る（[frontend/live/selection.md](../frontend/live/selection.md)）。
- ① player の動的 import チャンク（`assets/dist-*.js`）を、「再生」を押す前は読まず、押した後に読む。
- ⑤ 中継が 503（本文つき）を返すと、容量エラーの見出し・切替直後の案内・本文が出る。再読み込みの前の中継の GET はちょうど 2 件である（player の 1 回と取り直しの 1 回）。再読み込みで復帰する。
- ⑧ 離脱で中継の要求が 3 秒以内に閉じる。チャンネル切替、SPA 内の別画面への移動、ページを離れる（`about:blank`）の 3 つを見る。

<details>
<summary>根拠</summary>

- 選択と視聴開始の分離: `page.route`、`page.goto`
- 2 件付く失敗の仕方の固定: `aria-current="page"`、`href`、`serviceId`、`pages/live.test.tsx`
- 503 の後の 2 件: `lib/live.ts` の `retryLiveFailure`

</details>

#### 実再生と終わりの判定（③・⑦・⑪。実 Chrome）

③⑦⑪は実 Chrome でだけ回す。bundled Chromium は、player が出す H.264 をデコードできない。

- ③ 実再生。3 秒で `currentTime` が進み、`videoWidth` が 0 より大きく、`readyState` が 3 以上になる。先読みの計器が数値になり、`NaN` を描画していないことも見る（[frontend/live/metrics.md](../frontend/live/metrics.md)）。
- ⑦ 応答の終わり。中継の応答（10 秒の TS）が終わると、先読みを再生し終えてから中立のエラーになる。映像の位置が 8.5 秒以上で、映像が最後に進んでから 4 秒以内であることを見る。4 秒以内を見るのは、12 秒で出る停滞のエラーと区別するためである。再読み込みで中継を取り直すことも見る。
- ⑪ 停滞。中継が 4 秒ぶんを流した後、接続を開いたまま書くのを止める。映像が止まってから 10〜20 秒で中立のエラーになり、その後 3 秒以内に中継の要求が閉じることを見る。

#### 音声の切替（`web/e2e/live-audio.mjs`。サーバーも DB も不要）

音声の主 / 副の切替は、サーバーも DB も使わず、ビルドしたフロントエンドだけで確かめられる。

`pnpm preview` だけで回る。`/api/**` は route で差し替え、中継は Node の HTTP サーバーへ向ける。中継に返す TS は音声 PID を 2 本（主 440 Hz / 副 880 Hz）持ち、ffmpeg で一度だけ作る。この TS を実時間で流す。丸ごと返すと player が入力を先まで変換し、切替が効くまで先読みの分だけ遅れるためである。

```sh
cd web && pnpm build
pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
```

判定は実 Chrome で、WebAudio で左右の周波数を見る。

1. 標準 → 副音声 → 主音声 → 副音声と切り替えると、聞こえる周波数が 440 / 880 / 440 / 880 Hz になる。切替の間に中継の新しい要求は出ない。
2. `?audio=sub` を付けて開くと、最初から 880 Hz になる。

音声の適用で副を選んでも主の音声にする変異では、副音声の 2 回と `?audio=sub` で落ちることを確かめてある。変異なしでは、切替から聞こえる音が替わるまで 2〜2.5 秒かかった。

<details>
<summary>根拠</summary>

- 丸ごと返すと切替が遅れる: `player.d.ts` の `selectAudio`（いま変換している位置に再生が届いたときに効く）
- 音声の適用: `applyTsAudio`

</details>

### CI での扱い

②のうち DB に投入したチャンネルに依存する判定は、CI では回さず、ローカルの受け入れ確認として手で回す。①はさらに実 mirakc・実チューナーも要る。音声の切替はサーバーも DB も使わないので、CI で回る。

前者は `web/e2e/live.mjs`（`e2e-needs: db-state`）で、後者は `web/e2e/live-audio.mjs` である。後者は CI の browser-e2e が回す。
