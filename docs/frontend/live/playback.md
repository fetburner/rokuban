> [live.md](../live.md) のブラウザ再生能力とエラー処理。索引から辿る

# ブラウザ再生能力とエラー処理

ライブ視聴と録画 HLS は hls.js で再生する。ライブを再生する前にプレイリストを probe して HTTP 層の失敗を分類し、再生中は hls.js の致命的エラーと再生位置の停滞を扱う。録画 HLS の選択、世代切替、位置復元は [録画再生](../recordings/playback.md) に記す。

## 再生セッションの所有

再生処理は、HLS 資源の寿命、再生意図、位置、画面表示の責務を分ける。

`LivePlayer` は操作 UI を描き、再生元からセッション鍵を作る。HLS 資源の寿命、再生意図、録画位置は別々の hook が所有する。

```mermaid
flowchart TD
  UI[LivePlayer と LiveErrorMessage の UI] --> KEY[再生元から作る sessionKey]
  KEY --> SESSION[useHlsSession の probe と HLS 資源]
  SESSION --> RECOVERY[usePlaybackRecovery の再生意図と復帰]
  SESSION --> POSITION[usePlaybackPosition の録画位置]
```

| 所有者 | 責務 |
|---|---|
| `LivePlayer` | 操作 UI、セッション鍵と画面に渡すエラー分類を組み立てる |
| `LiveErrorMessage` | unreachable / capacity / other の案内と本文を表示する |
| `useHlsSession` | probe の AbortController、hls.js、media / HLS listener、診断 interval を作成し破棄する |
| `usePlaybackRecovery` | 再生中の意図、字幕状態、停滞判定、録画 HLS の 410 引き継ぎを保持する |
| `usePlaybackPosition` | 録画 HLS の開始位置、世代・画質切替時の持ち越し、位置保存条件を保持する |

`sessionKey` は mode、site、network / service / recording id、source URL、retry generation、録画 HLS の開始位置から作る。同じ source の画質切替でも URL が変われば新しい HLS 資源を作る。録画 id が変わった場合は `usePlaybackPosition` が旧録画の位置を適用しない。

setup では sessionKey と一致する回復・位置セッションを始め、AbortController で probe を行い、成功したら hls.js を作って listener と interval を登録する。cleanup は probe を abort し、media listener と interval を外し、hls.js を一度だけ破棄して video source を解放する。イベント、遅延した promise、fatal destroy 後の通知は、sessionKey と生存状態を確かめてから適用する。

音声トラックの変更は現在の hls.js に適用し、HLS 資源を作り直さない。字幕表示と再生意図は切替前の値を recovery が渡す。ライブの自動降格は回復 hook の停滞判定を使うが、録画 HLS には適用しない。録画 HLS の位置持ち越しと世代切替は [録画再生](../recordings/playback.md) に記す。

この分割は hls.js の寿命と再生判断を分けるもので、再生方式は従来通り hls.js である。`RecordingPlayer` と共有する `useChapterPlayback` は章境界の停止・seek を扱い、HLS 資源の寿命や録画 HLS の位置保存とは別の責務である。

<details><summary>根拠</summary>

- `sessionKey` の構成: `createPlaybackSessionKey`（`lib/playback-session.ts`）
- HLS 資源と event cleanup: `useHlsSession`（`lib/use-hls-session.ts`）
- 再生意図と stall tracker: `usePlaybackRecovery`（`lib/use-playback-recovery.ts`）
- 録画 HLS の位置と保存条件: `usePlaybackPosition`（`lib/use-playback-position.ts`）
- 章境界の seek と停止: `useChapterPlayback`（`lib/chapter-playback.ts`）
- StrictMode cleanup: `live-player.test.tsx` の「StrictMode の probe は初回 cleanup で abort され」
- interval cleanup: 同テストの「診断 callback が無くても session cleanup は HLS の interval を clear する」
- 古い通知: 同テストの「fatal teardown 後に遅れて届いた LEVEL_LOADED は録画位置を確定しない」と「old session の play() 拒否は新しい録画の再生状態を止めない」
- 位置持ち越し: `live-player.test.tsx` の「profile 切替中は同じ録画の位置を引き継ぎ、別録画は開始位置に戻す」
- 停止中の切替: 同テストの「paused の録画 HLS を profile 切替しても canplay では再開しない」と `playback-session.test.ts`
- エラー案内: `live-error-message.test.tsx` の unreachable / capacity の表示検証

</details>

## hls.js の読み込みと非対応表示

hls.js は再生画面だけが動的に import する。他の画面の初期バンドルには含めない。ビルドで独立チャンクになることを確認する。

プレイヤーが使う hls.js の型は、ライブラリの型宣言から導出する。そのため、コンパイラがイベント名に応じてコールバックの引数の型を検査する。型専用の import はコンパイル時に消えるため、hls.js を読み込むタイミングは実行時の import で決まる。

再生可能かどうかは `Hls.isSupported()` で決める。真なら hls.js を作り、偽なら再生方式に応じた非対応メッセージを表示する。`canPlayType()` の戻り値で経路を変えない。ブラウザが HLS の MIME に `maybe` を返すことは、アプリが配る TS を再生できる根拠にならない。

`Hls.isSupported()` が偽のときは `<video>` に m3u8 URL を渡さず、利用者が理由を読める案内を出す。

<details><summary>根拠</summary>

- 動的 import と方式別の非対応表示: `components/live-player.tsx`
- 独立チャンクの読み込み: `web/e2e/live.mjs`
- hls.js の型宣言から導出した型: `lib/hls-player.ts`
- `canPlayType()` が `maybe` でも hls.js を使う: `pages/recording-detail.test.tsx`

</details>

## ライブ再生前の probe

ライブ playlist の GET を 1 回行い、到達可能性と HTTP status を確かめてから hls.js に URL を渡す。hls.js のエラーイベントは HTTP status や応答本文を持たないため、probe の応答で失敗を分類する。

probe はセグメント要求と同じアプリ配信を通るので、idle GC の last-access 更新にも乗る。成功時は同じ応答本文から、全プロファイルを束ねた master かを調べる。

<details><summary>根拠</summary>

- probe 関数: `probeLivePlaylist`（`lib/live.ts`）
- probe の後に再生 URL を渡す: `LivePlayer`
- master 判定: `bundlesProfiles`

</details>

## HTTP エラーの分類

ネットワーク到達不能は中立の文言、503 は再試行を案内する容量エラー、その他の status は本文を含めて表示する。録画 HLS も同じ分類関数を使い、録画向けの見出しと案内文を出す。再読み込みは probe からやり直す。

503 はライブではセッション上限・チューナー枯渇・シャットダウン中などを表す。録画 HLS では変換待ちの上限到達などを表す。原因の違いは応答本文で伝え、配信方式ごとの例外分類は置かない。

<details><summary>根拠</summary>

- 共通分類: `classifyLiveLoadError`（`lib/live.ts`）
- 方式ごとの見出し・案内文: `playbackStrategy`（`lib/playback-mode.ts`）
- 応答本文を UI まで運ぶ: `LiveErrorMessage`

</details>

## 再生中の失敗と停滞

hls.js の致命的エラーは再生を止め、方式に応じたエラー表示を出す。表示後も裏でセグメント要求が続かないよう、インスタンスを破棄する。

ライブ映像の停滞は `currentTime` を 1 秒ごとに観測し、12 秒進まないときに画質の自動降格を試す。`stalled` / `waiting` は MSE で正常時にも発生するため、失敗判定には使わない。録画 HLS ではライブ向けの自動降格をしない。詳細は [画質選択と自動降格](quality.md) を参照する。

<details><summary>根拠</summary>

- hls.js の致命的エラー: `Hls.Events.ERROR`、`data.fatal`
- 停滞の観測: `watchLiveDiagnostics`、`observeStall`
- 12 秒の境界、pause と hidden の抑止: `live-player.test.tsx`

</details>
