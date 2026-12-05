> [live.md](../live.md) の離脱とチャンネル選択。索引から辿る

### 離脱とチャンネル選択

ライブでは、中継の要求 1 本が mirakc のストリーム 1 本になる。チャンネルを切り替えたりページを離れたりして要求を閉じれば、mirakc への接続も閉じてチューナーが解放される。離脱をサーバーへ知らせる要求は送らない。

#### 離脱時にプレイヤーが止めるもの

チャンネルを切り替えると、プレイヤーは取り直しを中断し、player を破棄して中継への要求を閉じる。ページを離れたときも同じ cleanup が走る。

<details><summary>根拠</summary>

- 切り替えの検知: ページは選択を替えると `LivePlayer` をアンマウントし（`pages/live.tsx` の `playingKey`）、effect の cleanup が走る
- player の破棄: `destroy()` と `<video>` の `src` 解除
- 切替で player を破棄する: `live-player.test.tsx` の「チャンネルを切り替えると、旧チャンネルの player を 1 回だけ破棄して新しい中継を読む」
- 実ブラウザで中継の要求が中断される: `web/e2e/live.mjs` の D（チャンネルの切替）と E（番組表への遷移）。要求が閉じたことを、中継を配る Node のサーバーで見る
- 要求を閉じると mirakc への接続も閉じる: [api/media/live.md](../../api/media/live.md) §切断と停止

</details>

#### チャンネル選択と視聴開始の分離

チャンネルの選択と視聴の開始は別の操作なので、ザッピングのたびにチューナーは取られない。中継を開くのは、利用者が明示的に「再生」を押したチャンネルだけである。

`?service=` を切り替えるだけでは中継の要求は出ず、一覧を何度触っても、取られるチューナーは増えない。チューナーが足りなければ mirakc がストリームを開けず、中継は 503 を返す。

<details><summary>根拠</summary>

- 選択だけでは中継を開かず、再生同意が必要: [selection.md](selection.md) の `playingKey` / `selectedKey`、`LivePlayer`
- 別チャンネルへ切り替えたときの選択状態と要求数: `pages/live.test.tsx`「再生中に別チャンネルへ切り替えると選択状態に戻る（同意はチャンネルごとに必要）」、`streamFetchCallCount()`
- 実ブラウザでの要求ログ: `web/e2e/live.mjs` の ⓪（開いた直後は 0 件）と D（切り替えて「再生」を押す前は 0 件）
- mirakc がストリームを開けないときの 503: [api/media/live.md](../../api/media/live.md) §失敗

</details>

#### 503 の案内文言

容量不足（503）のエラー文言には、「30 秒ほど待って再読み込み」という具体的な案内を付ける。待てば直ることが読めないと、利用者が壊れていると誤解して再読み込みを繰り返し、状況を悪化させる。

チャンネルを替えた直後の 503 は、前のチャンネルのチューナーの解放待ちでありうる。mirakc は、閉じたストリームのチューナーを非同期に解放するからである。30 秒は HLS のセッションの idle 期限から決めた値である。中継での解放は、conformance の 5 秒の期限内に終わった。

<details><summary>根拠</summary>

- 容量不足の分類: `capacity`
- 案内文言の実装: `LiveErrorMessage`、`playbackStrategy`
- 解放の時間: `internal/mirakc/conformance/liverelease` の `TestLiveStreamReleaseUnderRecording`

</details>

#### テストの範囲

jsdom は実再生を測れないので、判定を fetch のモック・偽の player・純関数の 3 層に分ける。MSE での再生、応答の終わり、切替と離脱による中継の要求の中断は、実ブラウザで確認する。

1 層目は、fetch をモックして、取り直しの回数、分類ごとの表示、取り直しの中断を確認する。2 層目は、player を偽物に差し替えて、URL、`follow`、error と `completed` の扱い、破棄の回数、計器と停滞の観測を確認する。3 層目は、URL の組み立て・エラー分類・停滞の判定・先読みの値・初期チャンネル選択・時間窓を純関数として確認する。

<details><summary>根拠</summary>

- 1 層目と 2 層目: `components/live-player.test.tsx` の「LivePlayer / ライブの中継（放送 TS の 1 本）」。偽の player は `useTsSession` の `createPlayer` で差し替える
- 3 層目: `lib/live.test.ts`
- 実ブラウザ: `web/e2e/live.mjs`（手順は [runbook/live.md](../../runbook/live.md) §②）

</details>
