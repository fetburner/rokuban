> [media.md](../media.md) のライブの中継。索引から辿る

### ライブ視聴の中継

ライブの中継は、1 リクエストにつき mirakc のストリームを 1 本開き、放送 TS をそのまま返す。変換・セッション・画質プロファイルは持たない。LAN の中で見る前提なので、帯域を下げる変換もしない。

URL は `/api/sites/{site}/networks/{networkId}/services/{serviceId}/live/stream` である。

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

#### 無効時の応答

ライブを無効にすると、ライブのルートは登録されず、JSON の 404 を返す。SPA のフォールバックには落とさない。

対象は `live.enabled: false` のときのライブのルートである（[rest.md](../rest.md)「機能の有効/無効は能力 API で観測する」）。落とすと「無い」が HTML の 200 になり、probe するクライアントが成功と誤認する。入口そのものを出さない判断は `GET /api/capabilities` 側にある。

<details><summary>根拠</summary>

- 無効時と、撤去した URL（`playlist.m3u8`・`leave`）が 404 になる: `TestLiveMount_DisabledDoesNotFallBackToSPA`

</details>

#### 資源同定

ライブの URL はサイト・ネットワーク・サービスで資源を名指しし、セッション ID は URL にもクッキーにも置かない。中継は要求ごとに閉じるので、同じ URL への再要求はいつでも新しい中継を開く。

セッションを作って ID 付きの URL を配る設計は採らない。導出物の identity を宛先にしてしまうためである。宛先は「このサービスが見たい」という要求で名指しする。

<details><summary>根拠</summary>

- セッション URL に導出 ID を置かない: 不変条件 9
- 資源同定を先に決める: 不変条件 11

</details>

##### パスの id 空間

ライブの URL の network と service の id は、サービス一覧 API と同じ SI の値にする。同じ階層に 2 つの id 空間を置かず、mirakc の合成 id への変換は streamer が担う。

`{networkId}` / `{serviceId}` は `GET /api/sites/{site}/services` と同じ SI の値である。mirakc が要求する Mirakurun 合成 service id（`networkId * 100_000 + serviceId`）は streamer 側で変換する。

同じ URL 階層に 2 つの id 空間を同居させない。`services/{serviceId}` が一覧では SI の値、ライブでは合成 id を指すとする。すると将来 `GET /api/sites/{site}/.../services/{serviceId}` を足したとき、どちらの空間か決められない。API の資源同定は差し替えコストが最も高い先払いなので、読者が 1 つ（同梱 SPA）しかいない今のうちに払う。

mirakc の id 規則を、Rokuban の一番外側に置かない。合成 id は mirakc / Mirakurun の内部規則であり、変換を web に置くと同じ規則の実装が Go と TypeScript に二重化する。URL は永続テーブルより差し替えが高いので、mirakc 固有の概念を置く場所として最悪である。

`serviceId` 単独では鍵にならない。SI の service_id は network をまたぐと一意でない（Mirakurun が合成 id を発明した理由そのもの）。宛先を SI の値で名指しするなら `networkId` も URL に要る。放送イベントを site・network・service・event の 4 つで引く場合と同じ形である。

<details><summary>根拠</summary>

- Mirakurun の合成 service id と実装箇所: `internal/programid.ServiceID`
- mirakc 固有概念を外側の設計に持ち込まない: 不変条件 7
- 放送イベントは site / network / service を含む id で引く: 不変条件 9、`(site, network_id, service_id, event_id)`

</details>

#### id の合成と検証

パスの id は 16 ビット符号なし整数の十進正準形だけを受け付け、読めなければ 400 にして mirakc には触れない。mirakc へは合成した整数を渡し、URL 文字列は渡さない。

パスの `(networkId, serviceId)` から、mirakc の `GET /api/services/{id}/stream?decode=1` の `{id}` を合成する。中継は 1 リクエストで閉じ、認可はリバースプロキシに委ねるので、DB を引く理由が無い。

mirakc へ渡すのは合成した整数で、URL 文字列は渡さない。そのため `%2F` や `%3F` を含む要求が mirakc の別 endpoint に化ける経路は無い。

先頭ゼロも拒否する。1 つのチャンネルを指す URL を 1 つに保つためである。中継は合成後の整数で mirakc を引くので、`1024` と `01024` を両方受けても中継は動く。受け付ける形は後から広げられる。一方で、一度受けた別名を後から拒むと、それに頼ったクライアントが壊れる。

不明な id を mirakc がどう扱うかは未測定であり、その挙動には依存しない。上流が要求を拒否した場合は、他の失敗と同じ 503 にする。

<details><summary>根拠</summary>

- mirakc の service id 合成: `internal/programid.ServiceID`
- id の正準形: `strconv.ParseUint(s, 10, 16)`
- `%2F` / `%3F` / 非数値 / 空 / 符号付き / 16 bit 超 / 桁あふれ / 全角数字 / 先頭ゼロは 400。偽 mirakc は要求を 1 件も受け取らない: `TestLiveStream_RejectsHostileIDSegments`
- mirakc の Request-URI は `/api/services/3192053248/stream?decode=1` ちょうどになる。固定するテスト: `TestLiveStream_MirakcPathIsComposedFromPathSegments`
- 上流拒否時の 503: `TestLiveStream_MirakcFailureIs503`

</details>

#### チューナーの調停

チューナーの調停は mirakc のリクエスト優先度に一元化し、枯渇時は録画が優先される。Rokuban は、ライブの優先度がルールの優先度より低いことを強制しない。

中継は `live.tuner_priority`（既定 1）を `X-Mirakurun-Priority` に載せて mirakc のストリームを開く。既定の ruler schedule priority（10）より低いため、枯渇時は録画が優先される（[recording.md](../../recording.md) §2「チューナー調停」）。

予約表を見てライブ要求を拒否しない。streamer を予約エンジンに依存させず、mirakc 固有の優先度を永続テーブルに持ち込まないためである。

Rokuban は `live.tuner_priority < rules.priority` を強制しない。前者は config、後者は運用中に DB で変える値である。両者を跨いで検証する権威は無い（[configuration.md](../../configuration.md) §config と DB の境界）。ルールの priority を 10 未満に下げれば、既定値のままではライブが録画に勝つ。運用者が両方の値を選ぶ。

<details><summary>根拠</summary>

- 優先度を mirakc への要求に載せる: `TestLiveStream_PassesComposedServiceIDAndPriority`

</details>

#### チューナーの共有

同じサービスを複数の視聴者が見るとき、mirakc はチューナーを 1 本で共有する。中継は視聴者ごとに mirakc へのストリームを開くので、共有するかどうかは mirakc が決める。

2 チューナー・3 波の構成で同じサービスを 2 本開くと、別の波のサービスも開けた。3 つ目の波は拒まれたので、チューナーは 2 本とも使われており、同じサービスの 2 本のストリームは 1 本のチューナーを共有している。

<details><summary>根拠</summary>

- `internal/mirakc/conformance/liverelease` の `TestLiveStreamSameServiceSharesTuner`。mirakc のイメージは conformance のハーネスが固定している

</details>
