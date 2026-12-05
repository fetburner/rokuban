> [runbook.md](../runbook.md) の一部。索引から辿る。

## ライブ視聴の確認手順

ライブ視聴の確認は 2 段に分かれる。**①は実 mirakc と実チューナーが要り、streamer が実際に ffmpeg を起動してチューナーを取るところを見る。** ②は mirakc が要らず、ブラウザ側の配線だけを見る。

②が見るのは、中継の実再生、失敗の表示、チャンネル切替と画面遷移で中継の要求を閉じることである。

### ① idle GC と実再生（実 mirakc が必要）

実 mirakc と実チューナーでライブ再生を始め、タブを閉じたあとにチューナーが回収されるところまでを確かめる。前提は、ライブ視聴を有効にし、ffmpeg が PATH にあり、画質プロファイルを 1 つ以上設定してあることである。

未解決: ライブの画面は mirakc の TS の中継を読むようになった。この節のメトリクス（`rokuban_live_*`）・離脱ヒント・同時視聴数の上限は HLS の経路のもので、画面から再生しても動かない。中継では、チューナーの解放を mirakc の `GET /api/tuners` で見る。

前提の設定は `live.enabled: true`、`live.ffmpeg`、`live.profiles` の 3 つで、[config.example.yml](../../config.example.yml) の `live:` 節に書いてある。

**`live.enabled` が false（既定）だと、そもそもライブに辿り着けない。** その場合は主ナビに「ライブ」が出ず、`/live` を直接開くと「この環境ではライブ視聴が無効です」になる。`config.compose.yml` の `live:` 節も `enabled: false` である。設定が効いているかは `curl -s http://localhost:40773/api/capabilities` の `live` が `true` かで確かめられる。

```sh
# config.compose.yml の live.enabled を true にしてから
docker compose restart rokuban
```

手順は次の 5 つである。実配信での一時停止確認（手順 5）は未実施である。

1. ブラウザで `/live` を開き、チャンネルを選ぶ。この時点ではまだ何も始まらない（選択と視聴開始は分離してある）。「再生」ボタンを押すと数秒で再生が始まる。
2. 別ターミナルでメトリクスを見る。

   ```sh
   curl -s http://localhost:40773/metrics | grep rokuban_live
   # rokuban_live_active_sessions{kind="live"} 0
   # rokuban_live_idle_gc_reclaimed_total 0
   # rokuban_live_leave_hints_total{result="deadline_shortened"} 0
   # rokuban_live_idle_gc_last_pass_timestamp_seconds 1.7...e9
   ```

   ライブ再生中は `rokuban_live_active_sessions{kind="live"}` が `1`（見ているチャンネル数）になる。
3. ブラウザのタブを閉じる（または別チャンネルへ切り替える）。離脱ヒントが届けば十数秒で `rokuban_live_active_sessions{kind="live"}` が `0` に戻り、`rokuban_live_idle_gc_reclaimed_total` が `1` 増える。詳細は「離脱ヒントと回収時間」に書いた。
4. チューナー本数が少ない環境で、複数チャンネルへ連続で「再生」を押す。上限に達したときの応答は「同時視聴数の上限」に書いた。
5. 実配信で一時停止しても誤ってエラーにならないことを確認する（未実施）。詳細は「一時停止の確認」に書いた。

#### 離脱ヒントと回収時間

タブを閉じたあとにチューナーが戻るまでの時間は、離脱ヒントが届いたかどうかで決まる。届けば十数秒、届かなければ 30 秒強かかる。

十数秒は猶予 8 秒（`3 × segment_seconds + 2s`）に GC 周期 4 秒ぶんの遅れを足した値で、実測は 13 秒だった。同時に `rokuban_live_leave_hints_total{result="deadline_shortened"}` も `1` 増えているはずである。**ここが増えずに回収された場合、ヒントは届いていない。** その場合の回収は `live.idle_timeout` 既定 30 秒 + GC 周期 4 秒 = 30 秒強後になる（実測 33 秒）。

```mermaid
flowchart TD
  A[タブを閉じる] --> B{離脱ヒントが届いたか}
  B -- 届いた --> C[猶予 8 秒 + GC 周期 4 秒]
  C --> D[十数秒で回収。実測 13 秒]
  B -- 届かない --> E[idle_timeout 30 秒 + GC 周期 4 秒]
  E --> F[30 秒強で回収。実測 33 秒]
```

この秒数は偽 mirakc + 偽 ffmpeg に対する実バイナリ（`rokuban server --roles streamer`）で実測した（ヒントあり 13 秒 / ヒント無し 33 秒）。`rokuban_live_active_sessions{kind="live"}` が 0 に戻るまでを 1 秒間隔でポーリングした。実チューナー・実 ffmpeg では未測定である。ffmpeg の停止に掛かる時間だけ伸びうるので、この手順で確かめる。

同じチャンネルを 2 つのタブで開いて片方だけ閉じると、`rokuban_live_leave_hints_total` は増えるが `rokuban_live_active_sessions{kind="live"}` は `1` のまま下がらない。残っているタブのセグメント要求が idle 期限を戻すためである。これがヒントを「停止命令」にしなかった理由そのものである（[api.md](../api.md) §ライブ視聴の HLS）。偽 mirakc に対する実バイナリでは実測済みである（2 秒ごとに `leave` を送りながらセグメントを取り続ける形で 20 秒間、セッションは落ちなかった。ヒント 10 回に対し回収 0 回）。

#### 同時視聴数の上限

同時視聴数が上限に達した場合も、チューナー自体が枯渇した場合も、503 が返る。画面には「チューナー不足または同時視聴数の上限」と、30 秒待つ案内が出る。チャンネルを選ぶだけではセッションは起きず、積まれるのは「再生」を押した本数だけである。

`live.max_sessions`（既定 4）に達した時点では 503 `too many concurrent live sessions on this process` が返る。チューナー自体が枯渇した場合は 503 `live stream unavailable` が返る。

**チャンネル選択自体（`?service=<Service.id>` を切り替えるだけ）はセッションを起こさない。** 選択と視聴開始は分離してあるため、ここで積まれるのは実際に「再生」を押した本数だけで、通り過ぎただけのチャンネルは対象外である。

以前あった 400ms のデバウンス（ザッピングでセッションが積まれないようにする緩和）は、選択自体がコスト 0 になったことで存在理由が消え、削除した。押して留まったチャンネルの前セッションは、離脱ヒントが届けば十数秒、届かなければ 30 秒強残る（手順 4）。

#### 一時停止の確認

実配信で一時停止してもエラー画面にならないことは、確認できていない（未実施）。一度でも再生が始まった後の一時停止中は、失敗と見なさないようにしてある。

停滞は再生位置の進み方で観測する。再生前と一時停止中は位置が進まないのが正常なので、猶予を数えない。実配信での確認は未実施である。e2e は合成 TS を実時間で配るだけで、実配信の中継とは挙動が異なる可能性がある。

実機で再生し、一時停止して 30 秒放置し、エラー画面が出ないことを見る。再開して再生が続くことも見る。

<details>
<summary>根拠</summary>

- 一時停止中を停滞と見なさない分岐: `paused`、`observeStall`、`live-player.test.tsx`
- 分岐を jsdom が測る: `live-player.test.tsx`

</details>

#### 画質の切替でチューナーが増えないことの確認（偽 mirakc + 偽 ffmpeg で足りる）

画質を切り替えても、1 サービスにつき ffmpeg が 1 つ、mirakc のチューナーが 1 本のままであることを確かめる。実チューナーは要らず、偽 mirakc と偽 ffmpeg で足りる。

見るのは「1 サービス = 1 ffmpeg = mirakc の 1 チューナー」が画質の切替で保たれることだけである。そのため、mirakc に何も要求しない偽 mirakc で確かめられる。`live.profiles` を 2 つ以上書いた config で `--roles streamer` を起動し、同じ `(networkId, serviceId)` に対して違う `?profile=` を順に取る。

実測の結果は次の通り（実バイナリ + 偽 mirakc + 実 ffmpeg 9.0.2。偽 mirakc は 90 秒の TS を実時間で流す）。

- `?profile=hd` → master は `hd.0.m3u8`（映像）と音声 `hd.1`〜`hd.3.m3u8` を指す。偽 mirakc の stream 要求は 1 件、`rokuban_live_active_sessions{kind="live"}` は `1`
- `?profile=sd`（切替）→ 同じセッションの別 master（`sd.0.m3u8` …）が返る。stream 要求も gauge も 1 のまま
- `?profile=does-not-exist` → 400（セッションを起こす前に拒否する）

**実チューナーでは未測定である。** 以下の手順で確かめる。

```sh
# 偽 mirakc（`GET /api/services/{id}/stream` だけ実装し、要求数を数える）
# 偽 ffmpeg（`internal/streamer/live_test.go` の installFakeLiveFFmpeg と同じ脚本）
B=http://localhost:40773/api/sites/default/networks/{networkId}/services/{serviceId}/live/playlist.m3u8
curl -s "$B?profile=hd" | tail -1            # 先頭のプロファイル
curl -s "$B?profile=sd" | tail -1            # 別プロファイル（同じセッション）
curl -s http://localhost:40773/metrics | grep 'rokuban_live_active_sessions{kind="live"}'
```

#### 音声（二重音声の主 / 副）の確認（実放送が必要）

二重音声の主 / 副が正しく分かれて聞こえることは、二重音声の放送でしか確かめられない。実放送の音声が想定どおりの形かは未検証である（[api/media.md](../api/media.md) §音声）。

想定する形は、SCE 2 つと `channel_configuration=2` の組み合わせである。手元で測ったのは次の 2 つである。

- 実バイナリ + 偽 mirakc + 実 ffmpeg で、合成した二重音声（440Hz / 880Hz のモノラル AAC 2 本を 1 フレームに継いだ TS）を流した。`hd.1`（標準）は L 440 / R 880、`hd.2`（主）は 440 / 440、`hd.3`（副）は 880 / 880 だった（HTTP 越しにデコードして左右の周波数を測った）
- ブラウザ側の切替は `node e2e/run.mjs live-audio`（下記 ②）。ただし見ているのは音声 2 本の切替で、二重音声の切替は見ていない

実放送では、番組表で「二か国語」「副音声」の番組を選んで次を確かめる。

1. 標準と主音声で、主だけが両耳から聞こえる
2. 副音声で、副だけが両耳から聞こえる
3. 副音声を聴いてから標準へ戻しても止まらない

番組名・放送局・手順を issue に残す。BS と地上波の両方があれば両方を見る。

### ② ブラウザ側の配線（mirakc 不要）

mirakc を使わずに、ブラウザ側の配線を Playwright の e2e で確かめる。中継の要求はスクリプトが立てる Node のサーバーへ向け直すので、streamer 側でライブ視聴を有効にする必要は無い。

e2e のスクリプトは `web/e2e/live.mjs` である。

**jsdom で測れない領域は、実装より先に判定手段を作る。** この ② はその教訓の実例である（CLAUDE.md「テスト規律」）。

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

`pnpm preview` だけで回る。`/api/**` は route で差し替え、中継はスクリプトの Node のサーバーが配る。合成 TS は MPEG-2 の映像と AAC の音声 2 本で、1 本目が 440Hz、2 本目が 880Hz である。実 Chrome の WebAudio で周波数を測り、主 → 副 → 標準 → 主と選ぶ。切替の間に中継の要求が増えないことも見る。

```sh
cd web && pnpm build
pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
```

変異で落ちることを確かめてある。player への音声の適用（`applyTsAudio`）を何もしない形にすると、副を選んでも 880Hz にならず、① で落ちる。

二重音声（1 本の音声の中の主 / 副）の切替は、実ブラウザでは見ていない。player へ渡す選択は `use-ts-session.test.tsx` の「二重音声なら selectDualMono で主 / 副を切り替える」が見る。

### CI での扱い

①と、②のライブ視聴の判定は、CI では回さずにローカルの受け入れ確認として手で回す。音声の切替の判定だけは CI で回る。

①は実 mirakc・実チューナーが要る。`web/e2e/live.mjs` は実サーバーと DB に投入した行に依存するので、`// e2e-needs: db-state` を宣言して CI の対象から外れる。`web/e2e/live-audio.mjs` はサーバーも DB も使わないので、要件を宣言せず、CI の browser-e2e で回る。
