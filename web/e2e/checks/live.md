> [web/e2e/README.md](../README.md) の一部。索引から辿る

### ライブ視聴（`live.mjs`・`live-audio.mjs`）

ライブは mirakc の放送 TS を中継する 1 本の URL（`.../live/stream`）を `Mpeg2TsPlayer` で再生する。**mirakc もチューナーも要らない** --- 中継の応答は `page.route` でブラウザ側から丸ごと差し替え、配るのは ffmpeg が作る MPEG-2 + AAC の 10 秒の TS である。離脱（⑧）と停滞（⑪）だけは、要求が実際に閉じるかを見るため、実時間で流す Node の HTTP サーバーへ向ける。手順は [docs/runbook/live.md](../../../docs/runbook/live.md) §②。

```sh
E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node e2e/run.mjs live
node e2e/run.mjs live-audio
```

ライブの判定は、再生は実 Chrome（`channel: 'chrome'`）で回す。Playwright 同梱の Chromium は H.264 / AAC を再生できない。番組の軸と「最初から」の判定（#1022）も同じ理由で実 Chrome を使い、録画の原本 TS（`Recording.media.playbackUrl`）を `Mpeg2TsPlayer` で読む。録画は ffmpeg が作る MPEG-2 + AAC の 30 秒の TS で、Range に応じて返す。

`E2E_LIVE_SERVICE_A` / `_B` に渡すのは **SI の `serviceId`** である。これは `E2E_LIVE_NETWORK_ID` と組で、DB へ投入した行の `(network_id, service_id)` そのもの。既定は `network_id=1`。

`/live` のページ URL は他画面と同じ `?service=<Service.id>`（合成 id）である。スクリプトは起動時に `GET /api/sites/{site}/services` から対応する `Service.id` を引く（`resolveServiceId`）--- 合成規則をスクリプト側に複製しない。中継の URL には SI の `serviceId` がそのまま載る。

`GET /api/capabilities` も `page.route` で `{live: true}` に差し替えるので、サーバー側の `live.enabled` は false（既定）のままでよい。差し替えないと画面が「無効です」になって判定が全滅する（issue #209）。①以降は「再生」ボタンを押した後の挙動を見るものなので、`page.goto` の直後に `clickPlay` でボタンを押す手順が入っている（issue #234 M7-1。下記⓪参照）。

**⓪ 選択と視聴開始の分離（issue #234 M7-1）は bundled Chromium だけで常に測れる**。チャンネルを開いた直後に中継の要求が飛ばないこと、「再生」ボタンを押した後に初めて飛ぶことを `page.route` の要求ログで観測する。中継は Worker が取るので、ページの `performance` のリソース表示には出ない。Playwright の要求で見る。

**①〜⑪ の内容（`live.mjs`）**

- ① player（`@mpeg2toh264/player`）のチャンクは、再生を押す前には読まず、押した後に読む。チャンク名は `dist/assets/dist-*.js`
- ③ 実 Chrome で `currentTime` が進み、`videoWidth` > 0、`readyState` ≥ 3。計器が `先読みn秒` の数値になる（「放送から」は出ない）
- ⑤ 中継が 503（本文つき）を返すと、容量エラーの見出し・本文・「チャンネルを切り替えた直後は」の案内が出る。取り直しの要求は 1 回だけで、`/live/stream` の GET はちょうど 2 件（player の 1 回 + 取り直しの 1 回）。200 に切り替えて「再読み込み」を押すと新しい要求が出て再生に戻る
- ⑦ 応答の TS を再生し終えてから中立のエラー（`ライブ視聴でエラーが発生しました。`）になる。エラーの時点の映像の位置が 8.5 秒以上であることを見る。「再読み込み」で新しい要求が出る
- ⑧ 離脱で中継の要求がサーバー側で閉じる（3 秒以内）。(a) チャンネル A で再生 → B に切り替えると A が閉じ、B の要求が来る。(b) 再生中に番組表へ移る。(c) 再生中に `about:blank` へ移る
- ⑪ 映像が止まってから 12 秒（`liveStallTimeoutMs`）で中立のエラーになる。止まってから 10 秒以上・20 秒以内。その後 3 秒以内に要求が閉じる

⑪ の閾値は実時間なので、この判定だけで 20 秒ほど掛かる。時計を止めると意味が変わる種類の判定であり、`page.clock` を使わない。

**`live-audio.mjs`** は中継の TS の音声を切り替える。音声は 2 本の別の PID（主 440 Hz、副 880 Hz。左右とも同じ音）で、WebAudio の左右の周波数を見る。標準 → 副 → 主 → 副（戻る）の切替で、切替の間に中継の新しい要求が出ないこと。`?audio=sub` で開くと最初から 880/880 になること。

**#1022（番組の軸・最初から・全局番組）** は `live.mjs` の後半で、ライブの軸から「最初から」で録画へ切り替え、軸の印でライブへ戻ると中継の新しい要求が出ることを見る。

### ライブ画面の番組境界（`live-boundary.mjs`）

ライブ画面が番組の予定境界をまたぐときの表示と再取得を、実 Chromium の `page.clock` で見る。jsdom の fake timer は実ブラウザのタイマー・描画・fetch の順序を再現しないためである。API は `page.route` で差し替える。2 局構成で、局 A は長時間番組が境界をまたいで続き、局 B は境界（分の途中）で番組が替わる。

- 通常の境界: 境界の前に境界窓が 1 回だけ取得される。境界をまたぐ 3 秒を 20ms 刻みで見て、番組の行が欠けない。境界窓への要求は合計 1 回
- 遅い回線: 境界を含む窓への全要求を局指定によらず保留する。局 A の行は残り、局 B の終了済み番組も次の番組も出ない。応答後に局 B の次の番組が出る
- タイマー遅延: 時計を境界の 3 分後へ一度に飛ばしても、その時点の放送中番組が出る
- 表示 tick が境界ちょうどに来る配置: 境界の前後を 1ms 刻みで見て、終わった番組の行が消える／残る瞬間がない

初回描画が fake 06:09:00 以後だと `[06:10:00, 06:11:00)` を先行取得するため、runner の速さで経路が変わらないよう描画前に fake 時計を止め、06:09:00 の前後の両配置を通す。境界窓だけを保留すると、境界を含む別の窓から次の番組が届いてしまう。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs live-boundary
```

実装を壊して落ちることを確かめたのは次の 3 つである。境界窓の先行取得を外すと、通常の境界・遅い回線・表示 tick が境界ちょうどの 3 ケースが落ちる。応答待ちの表示を全行空にすると、遅い回線が落ちる。応答待ちの旧窓を旧窓の時刻で判定すると、遅い回線が落ちる。タイマー遅延のケースは変異で確かめていない。
