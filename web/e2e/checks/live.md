> [web/e2e/README.md](../README.md) の一部。索引から辿る

### ライブ視聴（`live.mjs`）

ライブの中継の再生と、失敗・切替・遷移での振る舞いを、実 Chrome で見る。mirakc も実チューナーも要らない。jsdom は MSE での実再生も、中継の要求が実際に閉じたかも測れない。手順は [docs/runbook/live.md](../../../docs/runbook/live.md) §②。

```sh
E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node e2e/run.mjs live
```

中継（`/live/stream`）は、`page.route` でスクリプトの Node のサーバーへ向け直す。このサーバーが合成 TS（MPEG-2 + AAC）を実時間で配る。判定ごとに、最後まで配って閉じるか、途中で切るか、503 を返すかを切り替える。要求が閉じたかも、このサーバーで数える。

判定は実 Chrome（`channel: 'chrome'`）で回す。player は MPEG-2 を H.264 へ変換して MSE に渡し、Playwright 同梱の Chromium は H.264 を再生できないためである。映像を再生しない ⓪ だけは、同梱の Chromium で回す。

`E2E_LIVE_SERVICE_A` / `_B` に渡すのは **SI の `serviceId`** である。これは `E2E_LIVE_NETWORK_ID` と組で、DB へ投入した行の `(network_id, service_id)` そのもの。既定は `network_id=1`。

`/live` のページ URL は他画面と同じ `?service=<Service.id>`（合成 id）である。スクリプトは起動時に `GET /api/sites/{site}/services` から対応する `Service.id` を引く（`resolveServiceId`）--- 合成規則をスクリプト側に複製しない。中継の URL には SI の `serviceId` がそのまま載る。

`GET /api/capabilities` も `page.route` で `{live: true}` に差し替えるので、サーバー側の `live.enabled` は false（既定）のままでよい。差し替えないと画面が「無効です」になって、判定が全滅する。

**⓪ 選択と視聴開始の分離は、映像を再生しないので同梱の Chromium で測る**。チャンネルを開いた直後に中継の要求が出ないこと、「再生」ボタンを押した後に初めて出ることを、Node のサーバーに届いた要求で観測する。「タップだけでは要求が出ない」ことは jsdom では判定できない。たとえば `fetch` を丸ごとモックする Vitest のテストは、mock 自体を呼ぶかどうかしか見られない。`<video src>` への直接代入のように `fetch` を経由しない実ブラウザの資源取得は、原理的に検出できない。

番組の軸と「最初から」の判定は、API をすべて差し替える。ライブは中継を配り、録画の原本 TS（`Recording.media.playbackUrl`）は ffmpeg が作る 30 秒の TS を Range に応じて返す。「最初から」でライブの中継の要求が閉じ、「ライブへ戻る」で新しく開くことも見る。

**B1（応答の終わり）は実時間で約 60 秒待つ。** 合成 TS を最後まで配った後、再生が末尾に着いてから失敗が出るためである。時計を止めると意味が変わる種類の判定なので、`page.clock` を使わない（末尾「判定を足すときの規律」の逆向きの例である）。

### ライブの音声切替（`live-audio.mjs`）

音声の主 / 副の選択が、再生が途切れた後でも 1 秒以内に、実際に聞こえる音を替えることを、実 Chrome の WebAudio で見る。二重音声と、先読みがたまった録画は [playback.md](playback.md) §録画の音声切替 が見る。サーバーも DB も要らず、CI の browser-e2e で回る。手順と判定は [docs/runbook/live.md](../../../docs/runbook/live.md) §②の「音声の切替」にある。

```sh
E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
```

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
