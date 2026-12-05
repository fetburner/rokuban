> [live.md](../live.md) の音声・キー操作。索引から辿る

### 音声・キー操作

ライブの音声は、標準・主音声・副音声の 3 択で選ぶ。切替は player が取る音声を替えるだけで、再生の URL は変えない。チャンネルを切り替えても、音声の選択は保つ（一覧のリンクが音声の指定を運ぶ）。

字幕は未対応である。後続で扱う。

#### 音声の選択肢

音声の選択肢は標準・主音声・副音声の 3 つで、二重音声でない番組でも常に出す。音声が 1 本だけの番組では、どれを選んでも player の音声を替えない。

表示名は `標準` / `主音声` / `副音声` で、選択は `?audio=main|sub` に持つ。標準は書かない。

音声の本数は player の `audio` イベントで届く。

<details><summary>根拠</summary>

- 選択肢と URL の値: `LiveAudioChoice`、`validLiveAudio`（`lib/live.ts`）
- 一覧のリンクが `?audio=` を運ぶ: `pages/live.tsx`
</details>

#### 音声の適用

音声の適用は録画と同じ関数が行う。二重音声の番組では player の二重音声の切替を使い、副音声だけを副の側にする。標準と主音声は主の側になる。二重音声でなく音声が 2 本あれば、1 本目を標準・主、2 本目を副に使う。音声が 1 本だけなら、主と副の選択は変わらない。

適用は `audio` イベントが届くたびに呼び直す。音声の選択を副作用の依存に入れると、音声を切り替えるたびに player を作り直すので、入れない。音声は別の effect で適用する。

<details><summary>根拠</summary>

- 適用: `applyTsAudio`（`lib/use-ts-session.ts`）
- 選択の変更時の適用: `useTsSession` の `audio` の effect
- 実 Chrome での切替: `web/e2e/live-audio.mjs`（音声 PID が 2 本の TS で、標準・主・副の切替と、`?audio=sub` で開いたときの選択）
- 二重音声の切替: `use-ts-session.test.tsx`「二重音声なら selectDualMono で主 / 副を切り替える」
- player の API: `player.d.ts` の `selectAudio`、`selectDualMono`、`audio`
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
