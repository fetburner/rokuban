> [live.md](../live.md) の遅延・バッファの計器。索引から辿る

### 遅延・バッファの計器

視聴中の計器は先読みだけを出す。先読みは操作バーの「ライブ」印の横に置き、映像の受信済み範囲から 1 秒ごとに読む。

放送からの遅延は計器に出さない。player は放送の時刻も受信の端も公開していない（`player.d.ts` のイベントに無い）。`web/src` で TOT や PCR を読めば値は取れるが、放送 TS の解釈を `web/src` に持ち込むことになる。

#### 計器が表示する値

先読みは、現在位置を含む受信済み範囲の終端から現在位置を引いた秒数である。現在位置を含む範囲が無いときは値が無く、表示は「—」になる。

値が無い欄は、値が来るまで「—」を出す。値が来ない欄は置かない。

<details><summary>根拠</summary>

- 値の計算: `liveBufferAheadSeconds`（`lib/live.ts`）
- 表示: `formatLiveDiagnostics`（`lib/live.ts`）
- 1 秒ごとの読み取りと null の通知: `useTsSession`（`lib/use-ts-session.ts`）

</details>

#### 計器の位置づけ

計器は、いま見ている映像の先に何秒溜まっているかを示す。遅延の値ではないが、方法 1 では遅延が先読みより中央値で 0.76 秒長いだけだった（§実測）。差は中継・転送・変換の分で、遅延の大半は先読みである。

#### 計器の終わり

先読みの読み取りは、再生の停止・張り直し・アンマウントで止める。止めるときは、その時点の通知先へ空の値を渡す。

fatal なエラー（停滞を含む）の後は、表示をエラーにし、読み取りを止める。

<details><summary>根拠</summary>

- 停止の通知: `useTsSession` の `stopLiveWatch`（`lib/use-ts-session.ts`）
- 表示の終わり: `pages/live.tsx` のレンダー中の `setDiagnostics(null)`

</details>

#### 遅延の測定（計器の外）

中継の遅延は製品の計器では測らない。測定は計器の外で行い、製品には入れず、CI の gate にもしない。遅延は外れても遅くなるだけで壊れないためである。

遅延の定義は次のとおり。mirakc がバイトを送り出してから、そのバイトの映像が画面に出るまでの時間である。中継・転送・変換・MSE の先読みを含む。放送波から mirakc までは Rokuban が変えられないので含めない。

測定は 2 つの方法を分けて行う。

- 方法 1（遅延そのもの）: フレーム番号を画素に描いた合成の放送風 TS を実時間で作り、フェイクの mirakc から送り出す。実バイナリの中継を通して配り、実 Chrome のライブ画面で表示されたフレームの番号を読む。遅延は、表示の時刻からフェイクが送り出した時刻を引いた値である。合成映像は MPEG-2 のインターレース、GOP 15、B ピクチャあり、約 17 Mbps の CBR（地上波相当）とする。測定の前に、送り出しを既知の秒数だけ遅らせると測定値がその秒数だけ増えることを確かめる。
- 方法 2（本番の視聴条件）: 本番の同一局・同一端末・視聴者 1 人で 30 分、ライブ画面を再生して先読みを 1 秒ごとに記録する。停止は、最初に再生が始まった後の `waiting` から `playing` までを数え、起動の待ちは別に記録する。`dropped` は player の `stats` と `getVideoPlaybackQuality()` の両方を残す。画面がエラー表示に替わったら、その時刻を残す。`/api` の GET 以外の要求は止めて、止めた件数を記録に残す。

方法 1 と方法 2 の測定条件（端末、Chrome の版、測定日、地上波か BS か）は、結果と一緒に書く。HLS 経路の基準値は [live-hls](../../api/media/live-hls.md) §遅延と途切れの実測 にある。

#### 実測

方法 1 では、中継の遅延の中央値は 8.13 秒だった。大半は、起動直後の 1 回の停止の間に溜まった先読みである。

結果は次の表のとおり。条件は Apple M3 Max の MacBook Pro（macOS 27.2.1）、Chrome 158.0.8127.108、2026-12-06 である。映像は地上波相当の合成映像（MPEG-2 1440×1080 インターレース、約 17.5 Mbps）を使った。

| 項目 | 値 |
|---|---|
| 遅延の中央値 / p95 | 8.13 秒 / 8.23 秒 |
| 先読みの中央値 | 7.40 秒 |
| 遅延 − 先読みの中央値 | 0.76 秒 |
| 再生を押してから最初の映像まで | 1.23 秒 |
| 停止 | 1 回、6.90 秒（再生を押して 4.68 秒後から） |
| dropped（player の `stats` / `getVideoPlaybackQuality()`） | 0 / 3（表示 18,035 フレーム中） |

測り方の検査では、送り出しを 2 秒遅らせると遅延の中央値が 2.01 秒増えた。遅らせない 3 分と、2 秒遅らせた 3 分の比較である。

遅延の中央値は、HLS で測った 5.68 秒（[live-hls](../../api/media/live-hls.md) §遅延と途切れの実測）より長い。ただし、HLS の値はプレイリストの端からの遅れで、送り出しからの遅れではない。停止の長さ（6.90 秒）は先読みの中央値（7.40 秒）とほぼ等しい。停止の後の先読みは 7.11〜7.62 秒の間にあり、10 分間ほぼ動かなかった。

未解決: 起動直後の停止の原因は調べていない。

方法 2 は未測定である。

#### 再現手順

方法 1 は、使い捨ての DB と、ロールを api と streamer にして起動した実バイナリを使う。前準備と実行は次のとおりで、どれも web のディレクトリで回す。

計器は `web/e2e/live-latency/` にある。

```sh
# 合成の放送風 TS（660 秒）とフレームの索引を作る（一度だけ）
node e2e/live-latency/synth.mjs /tmp/e179-latency/synth660.ts 660
# 製品をビルドする（バイナリは web/dist を埋め込む）
corepack pnpm build
(cd .. && go build -o /tmp/e179-latency/rokuban ./cmd/rokuban)
# 測り方の検査（各 3 分）と本測定（10 分）
node e2e/live-latency/measure.mjs synthetic --seconds 180 --delay-line-seconds 0 --out /tmp/e179-latency/check-D0.json
node e2e/live-latency/measure.mjs synthetic --seconds 180 --delay-line-seconds 2 --out /tmp/e179-latency/check-D2.json
node e2e/live-latency/measure.mjs synthetic --seconds 600 --out /tmp/e179-latency/main.json
```

方法 2 は、手元でビルドした UI を `vite preview` で配り、api と streamer の URL を計器に渡す。引数は計器の冒頭のコメントにある。本番に対して実行するかは利用者が決める。

<details><summary>根拠</summary>

- 計器の置き場: `web/e2e/live-latency/`（`web/e2e/run.mjs` が拾う直下には置かない）
- 子プロセスとポートの扱い: `web/e2e/performance/environment.mjs`
- 中継が呼ぶ mirakc のエンドポイント: `internal/mirakc` のクライアント
- 先読みと遅延の関係: §実測の「遅延 − 先読みの中央値」

</details>
