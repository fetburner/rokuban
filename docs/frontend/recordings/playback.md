> [recordings.md](../recordings.md) のブラウザ再生。索引から辿る。

# 録画のブラウザ再生

詳細画面の再生枠にはプレイヤーを 1 つだけ置く。ごみ箱・失敗・キャンセルの録画にはプレイヤーを出さない。原本 TS の URL（API が返す再生 URL）が利用できる場合はその URL を使い、利用できない場合は encoded ファイルへフォールバックする。どちらも無ければ再生操作を出さない。

## 再生元の選び方

録画の状態と利用できるファイルに応じて、再生元を選び分ける。

| 録画の状態 | 選ぶ再生元 |
|---|---|
| 録画中で `playbackUrl` がある | 原本 TS（追従再生） |
| 完了後の取り込み中で `playbackUrl` がある | 原本 TS（追従再生） |
| 完了済みで cut でない encoded がある | encoded ファイル |
| 上記以外で `playbackUrl` がある | 原本 TS |
| 原本 TS が空で encoded がある | encoded ファイル |
| 原本 TS と encoded がどちらも無い | 再生なし |

`playbackUrl` が無い応答では TS の要求を作らない。encoded があればファイル再生を選び、無ければ再生できない状態を表示する。失敗・キャンセル・ごみ箱では、他の再生元が残っていてもプレイヤーを表示しない。

## 再生状態の所有と寿命

録画詳細が再生元と開始要求を持ち、video の実際の再生状態は子プレイヤーが持つ。再生状態の遷移は専用の純粋モジュールに集める。

| 値 | 保存先 | 寿命 |
|---|---|---|
| 再生元と表示段階 | `PlaybackState` | 録画 id ごと |
| 開始位置 | `PlaybackState.target` | 録画 id ごと |
| 自動再生要求 | 移動先 id と `PlaybackState` | 移動先で一度適用 |
| 現在位置と再試行回数 | `RecordingDetail` の ref | 録画 id ごと |

`unavailable` は再生元を待つ段階、`poster` は利用者が再生を始めるのを待つ段階、`player` は再生をプレイヤーに任せた段階を表す。プレイヤーを表示する前の再生元の選択は、録画 API の更新に追従する。表示後は版タブの手動選択、最後のエンコード版の消失、エラー後に再取得した詳細による再選択で再生元が変わる。

自動再生要求は次の録画 id に結び、録画切替のときに消費する。移動先に再生元がまだ無ければ `unavailable` が要求を保ち、再生元が届いた後に作るプレイヤーが最初の読み込みで `autoPlay` を使う。`autoPlay` は開始の要求であり、video が実際に再生中かは表さない。エラーのときは、各プレイヤーがエラー時点の再生状態を `wasPlaying` として録画詳細へ渡す。

開始位置は `resume` / `beginning` / 秒単位の `offset` で表す。原本 TS の `player` は `beginning` か固定 `offset` を持つため、保存位置の更新で再生 effect を張り直さない。現在位置は callback が最新値を同期して読むため ref に置き、位置が更新されても再描画しない。

エラー後に再取得した詳細は、取得開始時の録画 id・再生元・世代が現在も一致する場合だけ遷移に使う。応答が届く前に別の録画への移動、手動選択、player の作り直しがあった場合は、古い応答で新しい状態を上書きしない。

## 原本 TS の再生と世代

録画中から commit 後まで同じ URL で再生する。

録画 API は、原本 TS の URL（`media.playbackUrl`）を返す。原本が無い録画では省略する。録画中は ingest temp、commit 後は原本を同じ世代の URL で読む。詳細は [API の原本の TS の URL](../../api/media/recording.md#原本の-ts-の-url) を参照する。

原本 TS の player（`@mpeg2toh264/player` の Mpeg2TsPlayer）は `useTsSession` が生成から破棄まで所有する。録画中や取り込み中は入力がまだ伸びるため `follow` を立て、止まった時点で録画の終端として確定する。`follow` は player を作り直さず代入で切り替える。録画の完了や ingest の commit で作り直すと、位置がセッションの開始へ戻る。`usePlaybackPosition` は位置の持ち越しと保存条件を持ち、同じ録画の URL 切替だけに位置を渡す。別録画には現在の開始位置を使う。回復に渡す位置は、その録画で再生を始めたか、シーク（利用者の操作・チャプター移動・自動スキップ）で位置を移した後の位置だけである。再生もシークもしていない録画では `undefined` を渡す。

player の error は文言を読まずに回復へ渡す。回復の位置と再生中だったかは、error の前に観測した値を使う（`timeupdate`・`seeking`・`play`・`pause` で、セッションごとに持つ）。実装は、error の後の要素の状態に依存しない。実 Chrome では、player は error を出す前に video を作り直し、`currentTime` が 0 に、`paused` が true に戻った（観測。`player.d.ts` と README には書かれていない）。測ったのは `MEDIA_ERR_DECODE` の 1 種類だけで、他の error は未測定である。回復できなかった失敗は、詳細の失敗表示を出す。

error を受けたら、録画詳細を REST で再取得して再生元を選び直す（SSE の通知は使わない）。最新の `playbackUrl` で、観測した位置から player を作り直す。世代が替わっていれば新しい世代の URL で、替わっていなければ同じ URL で再開する。同じ URL での作り直しは 2 回までである。これは `recording-playback-state.test.ts` の「stops same-source TS retries at the existing two-attempt limit」で固定する。作り直した player は、error の時点で再生中だったときだけ操作なしで再生を続け、停止中だったときは再生を始めない。

世代を作り直す間は `playbackUrl` が省略される。その間も再生中に最後に得た URL を保持し、プレイヤーを外さない。新しい世代の URL が届いたら、プレイヤーと video 要素は替えずに読み込む URL だけを替え、最後の位置から続ける。

## 再生位置と操作

再生位置は録画全体の時間軸で扱う。

再生位置は `/api/recordings/{id}/playback-position` に録画時間軸のミリ秒で保存する。原本 TS と encoded は同じ値を共有し、profile ごとには分けない。cut 版は keep 区間を使って原本時間軸との対応を取る。

録画中は時間軸の右端を録画済み時間に置き、原本 TS の seekable 末尾は実際のシーク上限として使う。原本 TS は世代の URL を維持して seek する。再生開始ボタンを押す前に配信の要求を送らない。

player の時刻 0 は、原本の最初の映像フレームに置く（player の生成時に `zeroAtFirstVideo` を渡す）。章・再生位置・シークタイルの秒は同じ点を 0 とするので、これらの秒と player の秒は換算なしで一致する。

未解決: ffmpeg で作った合成のインターレース fixture を `zeroAtFirstVideo` で読むと、実 Chrome 158 では映像が止まる。実録画 1 本（1440×1080）では、20 秒の連続再生で止まらなかった（`totalVideoFrames` 603）。原因は未確認で、測定は [web/e2e/checks/playback.md](../../../web/e2e/checks/playback.md) に置く。

原本 TS の再生では、音声（標準・主・副）・字幕・文字スーパー・再生速度・PiP を共有操作バーから操作する。原本は 1 本なので画質の操作は無い。字幕は player が渡す PES を aribb24.js で描き、既定は入にする。描き方は [live/audio.md](../live/audio.md) §字幕と文字スーパーにある。encoded ファイルの再生では、画質も操作できる。字幕には WebVTT のサイドカーを使い、文字スーパーの行は出さない。原本 TS の速度は端末ごとの好みに保存し、ライブ視聴には適用しない。

`useChapterPlayback` は章境界の seek・停止タイマーを、encoded 再生の `RecordingPlayer` と原本 TS の `LivePlayer` が共有する。章は録画詳細だけが渡す。原本 TS の位置復元とは独立しており、encoded 再生の位置処理には TS セッションを使わない。

### 視聴済みの書き込み後のキャッシュ

視聴済みを書き込んだら、手元にある録画のキャッシュの印を先に書き換えてから取り直す。一覧へ戻った最初の描画から、新しい印を出すためである。

対象は手動の切り替えと、再生 90% での自動の印である。成功したら `settleRecordingWatched` が書き換えと無効化を行う。無効化だけだと、画面に無い一覧のキャッシュは古い印のまま残り、戻ったときに古い印を一度描いてから替わる。

書き換えるのは `/api/recordings` を先頭に持つキャッシュの録画だけで、印は放送イベントで束ねて返るので同じイベントの行を全部書き換える。PUT はサーバーが同じトランザクションで消す、押した行の再生位置も外す。行の出入りや棚の件数は推測せず、最後の無効化で正本の値に収束させる。書き換えの前に進行中の取得を止め、書き込みより前に出た取得が古い値で上書きしないようにする。

実ブラウザでの確認は [web/e2e/checks/recordings.md](../../../web/e2e/checks/recordings.md) に置く。

## 検証

ユニットテストと実ブラウザの判定で再生の切り替えを確かめる。

再生元の選択と `playbackUrl` が空のときのフォールバックは `recording-playback-source.test.ts` で固定する。世代切替の位置保持は `recording-detail.test.tsx` と `web/e2e/recording-playback-timeline.mjs` で固定する。

`recording-playback-timeline.mjs` は実 Chrome で、録画の時間軸と目印のフレームへのシークを測る。編集モードの境界操作と I キーは、フレームの番号を焼いた原本 TS で、取り込み済みと取り込み中の両方を測る。伸びるファイルへの追従と、ingest commit をまたぐ同じ URL の維持（player を作り直さず、位置が戻らない）も見る。世代切れの後は、停止直前の位置から操作なしで再生が進むことを見る。WebKit は対象にしない（理由は [web/e2e/checks/playback.md](../../../web/e2e/checks/playback.md)）。

同じ録画で URL が替わるときの位置の持ち越しと別録画の開始位置は、`live-player.test.tsx` の「世代の切替中は同じ録画の位置を引き継ぎ、別録画は開始位置に戻す」で固定する。

player の生存期間は `use-ts-session.test.tsx` で固定する。

- 「録画中は follow: true で生成し、完了すると false を代入する。player は作り直さない」
- 「error の後の回復の位置は、error の前に観測した位置である（currentTime が 0 に戻っていても）」
- 「StrictMode の二重 effect では、初回に作った player を load せず破棄し、残る 1 つだけに load する」

世代切れで回復に渡す位置は、`live-player.test.tsx` の次のテストで固定する。

- 「停止のまま録画の位置へシークした後の世代切れは、そのシーク位置を回復に渡す」
- 「ライブで再生した後に原本 TS へ切り替えて停止のままシークしても、世代切れの回復にそのシーク位置を渡す」
- 「再生もシークもしていない録画の世代切れは、位置を回復に渡さない」
- 「ライブの再生は録画の位置を確定しない。ライブから原本 TS へ切り替えて停止のまま世代切れしても、位置を回復に渡さない」
- 「録画 A で再生した印を、別の録画 B への切替に引き継がない」

回復できなかった失敗の後の再読み込み位置は、`live-player.test.tsx` の「error 後の再読み込みは、報告を止めた時点の録画位置から再開する」で固定する。

`recording-detail.test.tsx` は次を固定する。

- 「原本 TS はポスター操作後にのみ選択した世代の URL を player に渡す」: 再生開始の前に player を作らない。
- 「世代の切り替え中（playbackUrl が一時的に無い）」の各テスト: 最後の URL を保って同じ要素のまま続け、error の後に v2 へ替わっても、再生中なら操作なしで再生を続け、停止中なら始めない。
- 「原本 TS の再生は画質の操作を出さず、音声・字幕・文字スーパー・再生速度は出す」

再生状態の有効な段階と遷移は `recording-playback-state.test.ts` で固定する。最後のエンコード版を削除した後の表示と、遅れて届いた詳細応答の扱いは `recording-detail.test.tsx` で固定する。
