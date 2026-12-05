> [live.md](../live.md) のチャンネル選択と視聴開始、容量エラーの案内。索引から辿る

### 視聴の開始と容量エラー

#### チャンネル選択と視聴開始の分離

チャンネルの選択と視聴の開始は別の操作である。選択しただけでは中継へ要求を出さない。利用者が「再生」を押したチャンネルだけが、中継の要求を出し、mirakc のチューナーを取る。

`?service=` を切り替えても、プレイヤーはマウントされず、中継の要求は出ない。一覧を何度触っても、取られるチューナーは増えない。

<details><summary>根拠</summary>

- 選択だけでは player を作らない: `pages/live.tsx` の `playingKey` と `selectedKey`、`LivePlayer` の描画条件
- 別チャンネルへ切り替えたときの選択状態: `pages/live.test.tsx`「再生中に別チャンネルへ切り替えると選択状態に戻る（同意はチャンネルごとに必要）」

</details>

#### 中継の切断

チャンネルを切り替えるか、ライブ画面を離れると、player は破棄され、中継の要求は中断される。一時停止では player を破棄しない。中継は要求の context が切れた時点で mirakc への接続を閉じる（[api/media/live.md](../../api/media/live.md) §切断と停止）。サーバーに離脱の通知は送らない。

<details><summary>根拠</summary>

- player の破棄: `useTsSession` の cleanup
- 実 Chrome で切替と離脱のたびに中継の要求が閉じること: `web/e2e/live.mjs` の ⑧
- 切断でチューナーを解放する配線: `TestLiveStream_ClientDisconnectReleasesMirakc`（[api/media/live.md](../../api/media/live.md)）

</details>

#### 503 の案内文言

容量不足（503）のエラー文言には、「30 秒ほど待って再読み込み」という具体的な案内を付ける。

待てば直ることが読めないと、利用者が壊れていると誤解して繰り返しリロードや再訪問をし、状況を悪化させる。直前に別のチャンネルを見ていた場合は、mirakc がチューナーを解放する途中の可能性が高い（[api/media/live.md](../../api/media/live.md) §失敗）。

解放にかかる時間は、偽のチューナーでは 5 秒以内だった。実チューナーでは測っていない（未測定）。待ち時間の 30 秒は、実チューナーでの時間が分かるまでの案内の値である。実測で合わなければ、文言を直す。

<details><summary>根拠</summary>

- 容量不足の分類: `classifyLiveLoadError`（`lib/live.ts`）
- 案内文言の実装: `playbackStrategy`（`lib/playback-mode.ts`）、表示: `LiveErrorMessage`
- 解放が非同期で、偽のチューナーでは 5 秒以内に次の要求が通る: `internal/mirakc/conformance/liverelease` の `TestLiveStreamReleaseUnderRecording`

</details>
