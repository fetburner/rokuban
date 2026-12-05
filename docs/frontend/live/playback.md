> [live.md](../live.md) のブラウザ再生能力とエラー処理。索引から辿る

# ブラウザ再生能力とエラー処理

ライブ視聴は録画と同じ TS player で、中継の URL を読む。再生中は、player の失敗と終わり、映像の停滞を扱う。失敗の後は、同じ URL を取り直して失敗の種類を分類する。録画の原本 TS の世代切替と位置復元は [録画再生](../recordings/playback.md) に記す。

## 再生セッションの所有

画面の操作、再生の資源（player）、再生意図、録画位置は別々の担当が所有する。担当と責務は下の表で示す。

```mermaid
flowchart TD
  UI[LivePlayer と LiveErrorMessage の UI] --> KEY[再生元から作る sessionKey]
  KEY --> SESSION[useTsSession の player と失敗・停滞の判定]
  SESSION --> RECOVERY[usePlaybackRecovery の再生意図と復帰]
  SESSION --> POSITION[usePlaybackPosition の録画位置]
```

| 所有者 | 責務 |
|---|---|
| `LivePlayer` | 操作 UI、セッション鍵と画面に渡すエラー分類を組み立てる |
| `LiveErrorMessage` | unreachable / capacity / other の案内と本文を表示する |
| `useTsSession` | player の生成・load・音声・follow・破棄、失敗後の取り直し、映像の停滞、計器の 1 秒ごとの読み取りを所有する |
| `usePlaybackRecovery` | 再生中の意図、録画の原本 TS の error 引き継ぎを保持する |
| `usePlaybackPosition` | 録画の開始位置、世代切替時の持ち越し、位置保存条件を保持する |

`sessionKey` は mode、site、network / service / recording id、source URL、retry generation、録画の開始位置から作る。同じ source でも URL が変われば、新しい player を作る。

setup では sessionKey と一致する回復・位置セッションを始め、player を作って load する。cleanup は player を一度だけ破棄し、video の source を外す。イベント、遅延した promise、破棄後の通知は、sessionKey と生存状態を確かめてから適用する。

<details><summary>根拠</summary>

- `sessionKey` の構成: `createPlaybackSessionKey`（`lib/playback-session.ts`）
- player の生存期間と失敗・停滞: `useTsSession`（`lib/use-ts-session.ts`）
- 再生意図: `usePlaybackRecovery`（`lib/use-playback-recovery.ts`）
- 録画の位置と保存条件: `usePlaybackPosition`（`lib/use-playback-position.ts`）

</details>

## 失敗の後の取り直し

player の error は HTTP の状態も本文も運ばない。そこで失敗の後に、同じ URL を 1 回だけ取り直す。取り直しは今の状態を見るためで、最初の失敗の原因とは限らない。

取り直しが 503 なら、mirakc がストリームを開いていないので、チューナーも使っていない。容量エラーとして、再試行を案内する。取り直しが 200 なら、中継はいま開けている。要求を中断し、再試行を案内する中立のエラーにする。取り直しが届かなければ、到達不能を表す。その他の status は本文を含めて表示する。

取り直しは失敗のたびに 1 回だけで、取り直し自体は再試行しない。

<details><summary>根拠</summary>

- 取り直しと分類: `retryLiveFailure`（`lib/live.ts`）。分類は `classifyLiveLoadError`
- 取り直しの呼び出し: `useTsSession` の `fail`
- 503 の案内文: `LiveErrorMessage`、`playbackStrategy`（`lib/playback-mode.ts`）

</details>

## 再生中の失敗と停滞

ライブの再生は、次の 3 つのどれかで中立のエラーにする。player の error は上の取り直しを経由する。映像の停滞と入力の終わりは取り直さず、そのまま中立のエラーにする。エラーの後は、再読み込みで新しい player を作る。

- 映像の停滞: `currentTime` が 12 秒進まない。1 秒ごとに観測する。一時停止中と非表示タブでは数えず、基準を捨てる。
- 入力の終わり: player の `statechange` が `completed` を出す。player の契約では、入力を最後まで変換し終えた状態である。

ライブの `follow` は false にする。`follow` を true にすると、player は入力が伸びると見て、変換を終えずに入力を待つ（`player.d.ts` の `follow` の説明）。中継は応答の終わりで入力が終わるので、終わりを見せずに止まるおそれがある。終わりを停止として扱うのは、この理由による。中継を閉じたときに実 Chrome が `completed` を出すことは、まだ確かめていない（未検証）。

録画の再生では、停滞の判定はしない。録画の `follow` は、録画中の入力の伸びを見せるために使う。

<details><summary>根拠</summary>

- 停滞の判定: `observeStall`、`liveStallTimeoutMs`（`lib/live.ts`）。閾値は 12 秒
- 1 秒の観測と抑止: `useTsSession` の `setInterval`
- 終わりの扱い: `useTsSession` の `statechange`（`completed`）
- `follow` の契約: `player.d.ts` の `follow`、`PlayerState` の `completed`
- 入力の終わりの実機での確認: 未検証
</details>
