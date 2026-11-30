> [recordings.md](../recordings.md) のブラウザ再生。索引から辿る。

# 録画のブラウザ再生

詳細画面の再生枠にはプレイヤーを 1 つだけ置く。ごみ箱・失敗・キャンセルの録画にはプレイヤーを出さない。録画 HLS が利用できる場合は API の master URL を使い、利用できない場合は encoded ファイルへフォールバックする。どちらも無ければ再生操作を出さない。

## 再生元の選び方

録画の状態と利用できるファイルに応じて、再生元を選び分ける。

| 録画の状態 | 選ぶ再生元 |
|---|---|
| 録画中で `hlsPlayback` がある | 世代付き録画 HLS |
| 完了後の取り込み中で `hlsPlayback` がある | 世代付き録画 HLS |
| 完了済みで cut でない encoded がある | encoded ファイル |
| 上記以外で `hlsPlayback` がある | 世代付き録画 HLS |
| HLS が空で encoded がある | encoded ファイル |
| HLS と encoded がどちらも無い | 再生なし |

`hlsPlayback` が空の応答では HLS 要求を作らない。encoded があればファイル再生を選び、無ければ再生できない状態を表示する。失敗・キャンセル・ごみ箱では、他の再生元が残っていてもプレイヤーを表示しない。

## 再生状態の所有と寿命

録画詳細が再生元と開始要求を持ち、video の実際の再生状態は子プレイヤーが持つ。再生状態の遷移は専用の純粋モジュールに集める。

| 値 | 保存先 | 寿命 |
|---|---|---|
| 再生元と表示段階 | `PlaybackState` | 録画 id ごと |
| 開始位置 | `PlaybackState.target` | 録画 id ごと |
| 自動再生要求 | 移動先 id と `PlaybackState` | 移動先で一度適用 |
| 現在位置と再試行回数 | `RecordingDetail` の ref | 録画 id ごと |

`unavailable` は再生元を待つ段階、`poster` は利用者が HLS の再生を始めるのを待つ段階、`player` は再生をプレイヤーに任せた段階を表す。プレイヤーを表示する前の再生元の選択は、録画 API の更新に追従する。表示後は版タブの手動選択、最後のエンコード版の消失、エラー後に再取得した詳細による再選択で再生元が変わる。

自動再生要求は次の録画 id に結び、録画切替のときに消費する。移動先に再生元がまだ無ければ `unavailable` が要求を保ち、再生元が届いた後に作るプレイヤーが最初の読み込みで `autoPlay` を使う。`autoPlay` は開始の要求であり、video が実際に再生中かは表さない。エラーのときは、各プレイヤーがエラー時点の再生状態を `wasPlaying` として録画詳細へ渡す。

開始位置は `resume` / `beginning` / 秒単位の `offset` で表す。HLS の `player` は `beginning` か固定 `offset` を持つため、保存位置の更新で再生 effect を張り直さない。現在位置は callback が最新値を同期して読むため ref に置き、位置が更新されても再描画しない。

エラー後に再取得した詳細は、取得開始時の録画 id・再生元・世代が現在も一致する場合だけ遷移に使う。応答が届く前に別の録画への移動、手動選択、player の作り直しがあった場合は、古い応答で新しい状態を上書きしない。

## 世代付き録画 HLS

録画中から commit 後まで同じ URL で再生する。

録画 API は、profile ごとの master URL を返す。録画中は ingest temp、commit 後は原本を同じ世代の URL で読む。詳細は [API の録画 HLS](../../api/media/playback.md) を参照する。

録画 HLS の hls.js、probe、世代切替の復帰は [ライブ再生セッション](../live/playback.md) の `useHlsSession` と `usePlaybackRecovery` が扱う。`usePlaybackPosition` は録画 HLS の位置持ち越しと保存条件を持ち、同じ録画の profile / URL 切替だけに位置を渡す。別録画には現在の開始位置を使う。世代切れの回復に渡す位置は、その録画で再生を始めたか利用者が明示的にシークした後の位置だけである。どちらも無い場合は位置を渡さず、親は開始位置から作り直す。

世代が期限切れになると playlist 要求は 410 を返す。プレイヤーは録画詳細を再取得し、新しい世代の URL で止まる直前の位置から再開する。世代切り替え中に `hlsPlayback` が空になっても、再生中に最後に得た URL を保持する。新しい世代が届いたら同じ再生元を更新し、録画状態の通知だけでプレイヤーを作り直さない。

## 再生位置と操作

再生位置は録画全体の時間軸で扱う。

再生位置は `/api/recordings/{id}/playback-position` に録画時間軸のミリ秒で保存する。HLS と encoded は同じ値を共有し、profile ごとには分けない。cut 版は keep 区間を使って原本時間軸との対応を取る。

録画中は時間軸の右端を録画済み時間に置き、HLS playlist の seekable 末尾は実際のシーク上限として使う。録画 HLS は世代の URL を維持して seek し、範囲外では playlist の範囲内へ丸める。再生開始ボタンを押す前に HLS 配信の要求を送らない。

画質・音声・字幕・再生速度・PiP は共有操作バーから操作する。録画 HLS の速度は端末ごとの好みに保存し、ライブ視聴には適用しない。

`useChapterPlayback` は章境界の seek・停止タイマーを、encoded 再生の `RecordingPlayer` と録画 HLS の `LivePlayer` が共有する。章は録画詳細だけが渡す。録画 HLS の位置復元とは独立しており、encoded 再生の位置処理には HLS セッションを使わない。

## 検証

ユニットテストと実ブラウザの判定で再生の切り替えを確かめる。

再生元の選択と `hlsPlayback` が空のときのフォールバックは `recording-playback-source.test.ts` で固定する。世代切替の位置保持は `recording-detail.test.tsx` と `web/e2e/recording-playback-timeline.mjs` で固定する。録画 HLS の固定長 segment と変換再起動境界は `web/e2e/recording-segmented-vod.mjs` で測る。

同じ録画の profile 切替と別録画の開始位置は、`live-player.test.tsx` の「profile 切替中は同じ録画の位置を引き継ぎ、別録画は開始位置に戻す」で固定する。停止のまま録画の位置へシークした後の世代切れは、「停止のまま録画の位置へシークした後の世代切れは、そのシーク位置を回復に渡す」で固定する。ライブで再生した後に録画 HLS へ切り替えた場合は、「ライブで再生した後に録画 HLS へ切り替えて停止のままシークしても、世代切れの回復にそのシーク位置を渡す」で固定する。

再生状態の有効な段階と遷移は `recording-playback-state.test.ts` で固定する。最後のエンコード版を削除した後の表示と、遅れて届いた詳細応答の扱いは `recording-detail.test.tsx` で固定する。
