> [live.md](../live.md) のブラウザ再生とエラー処理。索引から辿る

# ブラウザ再生とエラー処理

ライブは、放送 TS の中継を Mpeg2TsPlayer で再生する。失敗の分類は、失敗した後に中継を 1 回取り直して行う。再生中は、player の失敗・中継の応答の終わり・再生位置の停滞をエラー表示に落とす。録画の原本 TS も同じ player で再生する。その世代切替と位置復元は [録画再生](../recordings/playback.md) に記す。

## 再生セッションの所有

画面の操作、再生の資源（TS の player）、再生意図、録画位置は別々の担当が所有する。担当と責務は下の表で示す。

```mermaid
flowchart TD
  UI[LivePlayer と LiveErrorMessage の UI] --> KEY[再生元から作る sessionKey]
  KEY --> SESSION[useTsSession の player と中継の取り直し]
  SESSION --> RECOVERY[usePlaybackRecovery の再生意図と復帰]
  SESSION --> POSITION[usePlaybackPosition の録画位置]
```

| 所有者 | 責務 |
|---|---|
| `LivePlayer` | 操作 UI と、セッション鍵を組み立てる |
| `LiveErrorMessage` | unreachable / capacity / other の案内と本文を表示する |
| `useTsSession` | player（`@mpeg2toh264/player`）の生成・load・音声・破棄を所有する。ライブでは、中継の取り直しと、計器と停滞の 1 秒ごとの観測も所有する |
| `usePlaybackRecovery` | 再生中の意図と、録画の原本 TS の error 引き継ぎを保持する |
| `usePlaybackPosition` | 録画の開始位置、世代切替時の持ち越し、位置保存条件を保持する |

`sessionKey` は mode、site、network / service / recording id、source URL、retry generation、録画の開始位置から作る。チャンネルを替えると URL が変わるので、新しい player を作る。

setup では、sessionKey と一致する回復・位置セッションを始め、player を作って listener を登録する。ライブなら 1 秒ごとの観測も始める。cleanup は、取り直しを中断し、観測と media listener を外し、player を一度だけ破棄して video source を解放する。player を破棄すると、中継への要求も閉じる。イベント、遅延した promise、失敗後の通知は、sessionKey と生存状態を確かめてから適用する。

再生意図は切替前の値を recovery が渡す。録画の位置持ち越しと世代切替は [録画再生](../recordings/playback.md) に記す。

<details><summary>根拠</summary>

- `sessionKey` の構成: `createPlaybackSessionKey`（`lib/playback-session.ts`）
- player の生存期間、取り直し、観測: `useTsSession`（`lib/use-ts-session.ts`）
- 再生意図: `usePlaybackRecovery`（`lib/use-playback-recovery.ts`）
- 録画の位置と保存条件: `usePlaybackPosition`（`lib/use-playback-position.ts`）
- ライブの StrictMode: `live-player.test.tsx` の「StrictMode でも player は effect の cleanup で 1 回だけ破棄される」
- 録画の StrictMode: `use-ts-session.test.tsx` の「StrictMode の二重 effect では、初回に作った player を load せず破棄し、残る 1 つだけに load する」
- 古い通知: `live-player.test.tsx` の「old session の play() 拒否は新しい録画の再生状態を止めない」
- 位置持ち越し: 同テストの「世代の切替中は同じ録画の位置を引き継ぎ、別録画は開始位置に戻す」
- 停止中の切替: 同テストの「停止中の録画は世代が替わっても、canplay では再開しない」と `playback-session.test.ts`
- エラー案内: `live-error-message.test.tsx` の unreachable / capacity の表示検証

</details>

## HTTP エラーの分類

再生前の probe は置かない。player が失敗したら、同じ URL を 1 回だけ取り直し、その応答で失敗を分類する。届かなければ中立の文言、503 は再試行を案内する容量エラー、その他の status は本文を含めて表示する。取り直しが 200 なら、本文を読まずに要求を中断し、再試行を案内する中立のエラーにする。

player の error は文言しか運ばず、文言はライブラリの契約ではない（不変条件 14）。中継では GET 1 回が mirakc のストリーム 1 本になるので、probe を置くと、視聴のたびにストリームを 1 回余計に開いて閉じる。取り直しなら、余計な要求は失敗の後の 1 回だけで、503 のときは mirakc がストリームを開かない。

取り直しで分かるのは今の状態で、最初の失敗の原因とは限らない。案内の目的は「今また試せるか」なので、今の状態で足りる。取り直しの最中にチャンネルを替えたときは、取り直しも中断して結果を捨てる。再読み込みは player の生成からやり直す。

503 は、チューナーの枯渇やシャットダウン中などを表す。原因の違いは応答本文で伝える。録画の原本 TS の失敗はこの分類を通らず、回復できなかったときは録画向けの見出しだけを出す。

<details><summary>根拠</summary>

- 取り直しと分類: `classifyLiveFailure`、`classifyLiveLoadError`（`lib/live.ts`）
- 503 で容量エラーと本文を出し、取り直しは 1 回だけ: `live-player.test.tsx` の「player の error の後に中継を 1 回だけ取り直し、503 なら容量のエラーと本文を出す」
- 200 なら中断して中立のエラー: 同テストの「200 の取り直しは本文を読まずに中断し、中立のエラーにする」
- 取り直しの最中の切替: 同テストの「取り直しの最中にチャンネルを切り替えると、結果を捨てる（エラーを出さない）」
- 方式ごとの見出し・案内文: `playbackStrategy`（`lib/playback-mode.ts`）
- 応答本文を UI まで運ぶ: `LiveErrorMessage`

</details>

## 再生中の失敗と停滞

ライブでは、player の error、中継の応答の終わり、再生位置の停滞の 3 つを失敗として扱う。どれも player を破棄し、中継を取り直して分類したエラーを出す。

中継の応答が終わるのは、mirakc の停止やチューナーの横取りのときである。player には `follow: false` を渡し、応答が終わったときの `statechange` の `completed` を失敗として扱う。`completed` は、入力を最後まで変換したことを表す契約のイベントである。`follow: true` で応答が終わったときの振る舞いは、契約に書かれていない。

停滞は、再生位置を 1 秒ごとに観測し、12 秒進まないときに失敗とする。`stalled` / `waiting` は MSE で正常時にも出るので、信号に使わない。「進んだ」は値が変わったかで見る。中継が 200 を返したままバイトを送らないと、player の error も `completed` も来ないので、停滞だけが拾う。

一時停止中と非表示タブでは数えない。非表示タブでは setInterval が間引かれるので、基準を捨てないと復帰時に誤発火する。ただし、録画の再生中に「ライブへ戻る」を押した直後は、新しい中継が再生できる状態になるまで video が paused のままである。この待ちを一時停止と読むと、届かない中継で「読み込み中」のまま止まるので、再開を待つ間は一時停止の抑止を外す。

<details><summary>根拠</summary>

- 契約: `web/vendor/mpeg2toh264` の `player.d.ts` の `follow`、`protocol.d.ts` の `PlayerState`
- 応答の終わり: `live-player.test.tsx` の「中継の応答が終わると（completed）失敗として扱い、エラーを出す」
- 停滞の判定: `observeStall`、`liveStallTimeoutMs`（`lib/live.ts`、`lib/live.test.ts`）
- 再開待ちの停滞: `live-player.test.tsx` の「録画の再生中にライブへ戻った後、新しい中継が 200 のまま映像が進まないと、video が paused でも停滞として数える」
- 一時停止と非表示タブ: 同テストの「paused のまま 13 秒進めても停滞にせず、取り直しもしない（自動再生の無い開始）」「非表示のタブでは 13 秒進めても停滞にしない」
- 実ブラウザで応答を途中で終わらせる判定: `web/e2e/live.mjs` の B1（応答の終わり）と B2（途中の切断）

</details>
