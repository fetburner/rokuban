# ライブ視聴の中継（mirakc の放送 TS）

### 1 リクエスト = mirakc への 1 ストリーム

ライブの放送 TS を mirakc のバイト列のまま返す。変換・セッション・画質プロファイルは持たない。LAN の中で見る前提のため、帯域を下げる変換は行わない。

#### 応答

200 で返し、種類と配信の扱いを示すヘッダーを付ける。長さは付けず、Range は無視する。伸び続けるストリームに範囲は無いためである。

ヘッダーは `Content-Type` が `video/MP2T`、`Cache-Control` が `no-store`、`X-Accel-Buffering` が `no` である。書き込みのたびに flush する。

mirakc へは、パスの (networkId, serviceId) から合成した service id と `live.tuner_priority` を渡す。id の検証と合成は [live-hls.md](live-hls.md) §id の合成と検証 と同じ入口を通る。

#### 切断とチューナーの解放

視聴者が接続を切ると、要求の context が切れる。すると mirakc への接続が閉じ、チューナーが解放される。サーバーは視聴者の数を数えず、セッションも持たない。

#### 失敗

mirakc がストリームを開けなければ 503 を返す。原因は問わず、チューナーの枯渇・404・503・接続不可のすべてを含む。mirakc の状態コードは返さない。枯渇が「ルートが無い」404 と見分けられなくなるためである。

サーバーは再試行しない。再要求はクライアントの責務である。200 を返した後に mirakc が閉じた場合は、応答をそのまま終える。

mirakc は閉じたチューナーを非同期に解放する。閉じた直後の次の要求は、解放が終わるまで 503 になりうる。

<details><summary>根拠</summary>

- 解放にかかる時間は `TestLiveStreamReleaseUnderRecording` のログで測っている。

</details>

#### 無効時の応答

ライブが無効なら、この経路は登録されず、JSON の 404 を返す。SPA には落とさない。判断は [live-hls.md](live-hls.md) §無効時の応答 と同じである。

#### チューナーの共有

同じサービスを 2 本開くと、mirakc は 1 台のチューナーを共有する。中継は視聴者ごとにストリームを分けるが、共有するかは mirakc が決める。

確かめたのは、2 チューナー・3 波の構成で、同じサービスを 2 本開いた後に別の波のサービスを開く手順である。別の波は開けた。

<details><summary>根拠</summary>

- テストは `internal/mirakc/conformance/liverelease` の `TestLiveStreamSameServiceSharesTuner` である。`-tags conformance` で、実 mirakc の harness を使う。

</details>

#### nginx

nginx の参照構成では、中継の経路だけ応答を溜めずに流す。

中継の location は `location ^~ /api/` の内側に入れ子で置き、`proxy_buffering off` を明示する。入れ子に置いた場合に選ばれることは、参照構成を nginx 1.29 のコンテナで通して実測した。

確認の手順は [runbook/nginx.md](../../runbook/nginx.md) にある。
