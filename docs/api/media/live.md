> [media.md](../media.md) のライブの中継。索引から辿る

### ライブ視聴の中継

ライブの中継は、1 リクエストにつき mirakc のストリームを 1 本開き、放送 TS をそのまま返す。変換・セッション・画質プロファイルは持たない。LAN の中で見る前提なので、帯域を下げる変換もしない。

id の検証と合成、チューナーの優先度、無効時の応答は HLS と同じである。それぞれ [live-hls.md](live-hls.md) の §id の合成と検証、§チューナーの調停、§無効時の応答 にある。

#### 応答

応答は 200 で返す。伸び続けるストリームには長さも範囲も無いので、長さは付けず、Range は無視する。mirakc から読んだ分は、書き込むたびに flush する。

付けるヘッダーは `Content-Type: video/MP2T`・`Cache-Control: no-store`・`X-Accel-Buffering: no` の 3 つである。

`X-Accel-Buffering: no` は、前段の nginx に応答を溜めさせないためのヘッダーである。参照構成では、中継の経路に `proxy_buffering off` も明示している。確認の手順は [runbook/nginx.md](../../runbook/nginx.md) §ライブの放送 TS 中継 にある。

#### 切断と停止

視聴者が接続を切ると要求の context が切れ、mirakc への接続が閉じてチューナーが解放される。プロセスを止めるときも、進行中の中継の context を切って mirakc への接続を閉じる。切らないと、HTTP サーバーの Shutdown が中継の終わりを待ち続け、停止の猶予を使い切る。

<details><summary>根拠</summary>

- 視聴者の切断: `TestLiveStream_ClientDisconnectReleasesMirakc`
- プロセスの停止: `TestLiveStream_ShutdownEndsRelay`

</details>

#### 失敗

mirakc がストリームを開けなければ 503 を返し、mirakc の状態コードは返さない。mirakc 4.0.0-dev.0 はチューナーの枯渇を 404 で返すので、そのまま返すと、ライブが無効なときの 404 と見分けられない。

サーバーは再試行しない。再要求はクライアントの責務である。200 を返した後に mirakc が閉じたときは、そのまま応答を終える。

mirakc は、閉じたストリームのチューナーを非同期に解放する。そのため、チャンネルを替えた直後の要求は、解放が終わるまで 503 になりうる。

<details><summary>根拠</summary>

- mirakc の 404・503・接続不可がすべて 503 になる: `TestLiveStream_MirakcFailureIs503`
- 枯渇の状態コードと、閉じてから次の要求が通るまでの時間: `internal/mirakc/conformance/liverelease` の `TestLiveStreamReleaseUnderRecording`

</details>

#### チューナーの共有

同じサービスを複数の視聴者が見るとき、mirakc はチューナーを 1 本で共有する。中継は視聴者ごとに mirakc へのストリームを開くので、共有するかどうかは mirakc が決める。

2 チューナー・3 波の構成で同じサービスを 2 本開くと、別の波のサービスも開けた。3 つ目の波は拒まれたので、チューナーは 2 本とも使われており、同じサービスの 2 本のストリームは 1 本のチューナーを共有している。

<details><summary>根拠</summary>

- `internal/mirakc/conformance/liverelease` の `TestLiveStreamSameServiceSharesTuner`。mirakc のイメージは conformance のハーネスが固定している

</details>
