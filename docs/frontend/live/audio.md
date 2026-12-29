> [live.md](../live.md) の音声・音量・キー操作。索引から辿る

### 音声・音量・キー操作

ライブの音声は、標準・主音声・副音声の 3 択で選ぶ。切替は、player が取る音声を替えるだけである。ライブと録画の切替をまたいで持ち越すのは、再生中だったかである。字幕と文字スーパーは aribb24.js で描き、どちらも切り替えられる。

#### 音声の選択肢

音声の選択肢は標準・主音声・副音声の 3 つで、二重音声でない番組でも常に出す。選択は URL に持ち、標準は書かない。

表示名は `標準` / `主音声` / `副音声` で、選択は `?audio=main|sub` に持つ。

標準と主は最初の音声を取る。副は、二重音声なら副の側を、そうでなければ 2 本目の音声を取る。音声が 1 本で二重音声でもない番組では、どれを選んでも同じ音声になる。

二重音声の標準は、主の側だけを両耳で聞く。player は二重音声の主と副のどちらか一方を取り、左右に分けて出す選び方を持たない。

番組の境目で音声の構成が変わると、player が `audio` イベントを出し直す。そのたびに選択を写し直す。

<details><summary>根拠</summary>

- 選択の写し方: `applyTsAudio`（`lib/use-ts-session.ts`）
- 構成が変わるたびに届くイベント: `player.d.ts` の `audio`
- 二重音声はどちらか一方を取る: `player.d.ts` の `selectDualMono`、`protocol.d.ts` の `AudioTracks` の `dualMonoSub`

</details>

#### 音声トラックの適用

選択は player の音声の選択で写し、中継の URL は変えず、player も作り直さない。メインの副作用の依存には音声の選択を入れない。入れると、音声を切り替えるたびに player を作り直すためである。

2 本の音声からは `selectAudio` で、二重音声の中からは `selectDualMono` で選ぶ。

選ぶと、先読み済みの分も含めて、バッファの中の音声が選んだ音声に置き換わる。先読みを聴き終えるのを待たず、バッファの中へ戻っても前の音声には戻らない。TS は読み直さず、映像も変換し直さない。同梱の player が、サービスの音声をすべて並行して読んで保持し、映像と別の SourceBuffer に入れているためである。

置き換えた後も、ブラウザが先に復号した分は前の音声のまま鳴る。遅れとして残るのはこの分で、合成 TS では約 0.3 秒だった。Chrome は再生が途切れるたびに先に復号する量を増やすので、2 度以上途切れた後の切替では、player が今の位置へシークし直してその分を捨てる。このシークの間は映像と音が止まる。

次の場合は、これから変換する分から替わる。

- 選んだ音声のサンプリング周波数が、再生中の音声と違う
- 選んだ音声が、バッファの途中から放送に現れた（現れた位置から替わる）

サンプリング周波数が違う音声へ切り替えても、音声は映像とそろったまま続く。同梱の player は、周波数が変わるところで音声の時刻を数え直す。

一時停止中に選んでも再生は始まらず、再開した後に替わる。

チャンネルを切り替えても音声の選択を保つ。一覧のリンクが `?audio=` を運ぶためである。

<details><summary>根拠</summary>

- 適用の API と、替わる範囲の契約: `player.d.ts` の `selectAudio`、`selectDualMono`
- 映像と音声を別の SourceBuffer に入れる理由と、遅れの測定: [web/vendor/mpeg2toh264/README.md](../../../web/vendor/mpeg2toh264/README.md) §Rokuban の変更
- 周波数が変わっても映像とそろう: `web/e2e/recording-audio.mjs` の ⑥
- 先読みがたまった録画と、再生が途切れた後のライブでの遅れ: `web/e2e/recording-audio.mjs`、`web/e2e/live-audio.mjs`
- 副作用の依存に入れない値: `audio`
- 選んでも中継を開き直さず、中継の URL にも載せない: `pages/live.test.tsx` の「設定メニューに標準・主音声・副音声があり、選択は URL だけを変える」

</details>

#### 音声切替の判定手段

判定は実 Chrome で、録画とライブに分けて行う。どちらも、設定メニューの選択肢を押してから、WebAudio で聞こえる音が選んだ音だけになるまでの時間を測り、1 秒を上限にする。前の音へ戻らないこと、音と映像が途切れないこと、TS や中継の要求が増えないことも見る。

録画の判定は、先読みがたまった状態で、音声 2 本と二重音声の両方を見る。続けて選んだとき、一時停止中に選んだとき、シークの直後に選んだときも見る。サンプリング周波数の違う 2 本では、替えた後の音が映像とずれないことを見る。ライブの判定は、合成 TS を実時間で配る中継を相手に、再生を 2 度途切れさせた後の切替を見る。

二重音声は合成の TS で確かめたもので、実放送の二重音声（1 本の音声の中の主と副）では確かめていない。

<details><summary>根拠</summary>

- ライブの判定: `web/e2e/live-audio.mjs`（手順は [runbook/live.md](../../runbook/live.md) §②）
- 録画の判定: `web/e2e/recording-audio.mjs`（判定の中身は [web/e2e/checks/playback.md](../../../web/e2e/checks/playback.md) §録画の音声切替）
- 二重音声で player に渡す選択: `use-ts-session.test.tsx` の「二重音声なら selectDualMono で主 / 副を切り替える」

</details>

#### 字幕と文字スーパー

字幕と文字スーパーは aribb24.js が描く。player が渡す PES は、中身も PID も読まずに aribb24.js へ渡す。

player は、選んだサービスの字幕と文字スーパーの PES を `private_stream_1` と `private_stream_2` のイベントで渡す。どちらのイベントも、字幕の層と文字スーパーの層の両方に渡す。どちらの層に描くかは、aribb24.js が PES の中身から決める。`pts` が `null` の PES は渡さない。受け取った時点の `video.currentTime` で時刻を埋めると、変換が再生より先読みする分だけ早く出るためである。

文字スーパーは独立 PES（`private_stream_2`）で送られ、PES 自身は PTS を持たない。player は、この PES の `pts` に直前の音声の時刻を添える。サービスに音声が無ければ、映像の時刻を添える。

aribb24.js の読み込みは、player を作るときに始める。読み終えるまでに届いた PES は 256 件まで溜め、読み終えたら渡す。読み込みに失敗しても、映像は止めない。

aribb24.js は、player の枠の中に置いた canvas に描く。この canvas は、インターレース解除の canvas より上に重ねる。解除の canvas は `<video>` の上に重なるので、下に置くと字幕が隠れる。

フォントは同梱しない。確認の対象は macOS の Chrome だけで、同梱すると容量・ライセンス・notice の負担が増えるためである。本文の字は、aribb24.js の既定のフォント指定に従って macOS の日本語フォントで描く。ARIB の追加記号は、aribb24.js が同梱の字形データで描く。外字（DRCS）は aribb24.js の既定の描き方に任せ、置き換え表は持たない。

<details><summary>根拠</summary>

- 両方の層に渡す・`pts` が `null` の PES を渡さない・読み込み前の PES を溜める: `lib/captions.test.ts`
- 購読するイベント: `player.d.ts` の `private_stream_1`・`private_stream_2`
- 文字スーパーの PES に添える時刻: `protocol.d.ts` の `PrivateStream.pts`
- 文字スーパーの PES に時刻が付く: `web/e2e/ts-captions.mjs` が出す `private_stream_2` の、`pts` が `null` の件数（実録画で 0 件）
- 描画と重ね順の判定: `web/e2e/ts-captions.mjs`（判定の中身は [web/e2e/checks/playback.md](../../../web/e2e/checks/playback.md)）

</details>

#### 切替をまたいで持ち越すもの

「最初から」と「ライブへ戻る」の切替をまたいで持ち越すのは、「再生中だったか」である。後始末の時点で一時停止の状態を読み、再生中なら、新しい player が再生できる状態になるのを待って再開する。

チャンネルの切替では何も持ち越さない。プレイヤーを閉じて選択に戻り、再生は利用者が始める（[selection.md](selection.md)）。

<details><summary>根拠</summary>

- 読む対象: `<video>` の `paused`、`LivePlayer` の cleanup
- 再開を待つイベント: `canplay`
- ライブの再生中に「最初から」を押すと、録画の再生が始まる: `web/e2e/recording-playback-timeline.mjs` のライブの世代切替
- チャンネルの切替でプレイヤーを閉じる: `pages/live.tsx` の `playingKey`

</details>

#### キー操作

ライブでも Space（再生 / 一時停止）・M（ミュート）・F（フルスクリーン）を使える。シークのショートカットと、端末共通の速度設定は、ライブに適用しない。

操作バーに同じボタンがあるので、キー操作も同じにする。

シークのページショートカット（← / →・J / L・0〜9）はライブに適用しない。番組軸は録画の再生時間軸とは別のもので、0〜9 の割合シークにも有限の尺が無い。

入力欄・選択欄・リンク・ボタン・編集可能領域・スライダーにフォーカスがある間は、ページショートカットを処理しない。動画要素は除外しない。ネイティブの操作部品を使わない自前の操作バーなので、二重処理は無い。

キー操作の適用表は [recordings/chapters.md](../recordings/chapters.md) §キー操作を参照する。

端末共通の速度設定は、通常のライブには適用しない（理由は [overview](overview.md)）。

<details><summary>根拠</summary>

- スライダーの判定: `[role="slider"]`
- 除外しない動画要素と二重処理の無さ: `<video>`、`controls={false}`
- 再生速度の指定: `playbackRate`

</details>
