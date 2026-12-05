> [operations.md](../operations.md) §5「streamer のスケール」。索引から辿る。

### streamer のスケール

streamer は録画配信とライブ視聴を担い、置き場所もスケールの仕方も別である。ロールは分けず、デプロイのパラメータだけを変える。

ロールを決めるのは「ソケットを持ち続けるか」だけで、mirakc を触るかどうかは判定軸に入らない（[overview.md](../overview.md) §ロール分類の基準）。同じロール・同じバイナリで置き場所を変える点は、`worker.queues` でキューごとに置き場所が決まるのと同じ構造である。

| | 置き場所 | レプリカ | 前段 | イメージ |
|---|---|---|---|---|
| 録画配信 / サムネイル | メディアストレージの隣 | 水平（N） | 素の round-robin | `Dockerfile.full`（共有 config が `live.enabled: true` で、起動時に ffmpeg を検査するため） |
| 原本の配信（ファイル・TS・コマ） | その置き場のメディアストレージの隣 | 既定 1 | 置き場の Prefix の後ろは素の round-robin | `Dockerfile.full`（コマの切り出しに ffmpeg を使うため） |
| ライブ視聴 | mirakc に到達できる場所（WAN 越しの pull を許す） | 既定 1 | `(site, networkId, serviceId)` の consistent hash | `Dockerfile.full` |

単一ホスト名の入口は、標準 Ingress の `Exact` / パス要素単位の `Prefix` だけで Service が一意に決まることを判定基準にする。派生物の配信は `/api/media/recordings`、原本のファイル・TS・コマは `/api/media/stores/<store>` の Prefix で分ける。ライブは有限の site 名ごとに `/api/sites/<site>/networks` を Prefix 化して streamer Service へ振り分け、既存の URL を維持する。

原本は、置き場ごとの Deployment `rokuban-recording-hls` が配る。置き場の media をマウントした Pod だけが原本を読めるので、置き場を追加するときは、その置き場の Prefix と Pod / Service の組を追加する。Pod は要求ごとに DB を引いてファイルを開き直し、要求をまたぐ状態を持たない。そのため replica を増やしても、前段は素の round-robin でよい。

Deployment と Service の名前 `rokuban-recording-hls` は変えない。Ingress・`storage.stores.*.internal_url`・`server.allowed_hosts`・運用者の設定が、この名前で参照するからである。

streamer は 1 プロセスが N サイトを束縛できる。`live.enabled: true` に束縛サイト数の制約は無く、0 サイト束縛（中央の録画配信 Deployment）はライブのルートを持たないだけで他のロールは通常どおり動く。`deploy/k8s/` では中央 streamer と site ごとのライブ streamer を別 Pod として出荷し、overlay が単一 Ingress に site 名を具体化した Prefix を追加する。

WAN に乗せてよいのは、失っても再取得できるストリーム（ingest の pull、ライブの pull）だけである。録画ストリームは乗せない（各サイトの mirakc がローカルに書くため）。[recording/reference.md](../recording/reference.md) §mirakc の多段集約と同じ軸である。素の TS の帯域目安は地上波 約 17 Mbps / BS 約 24 Mbps（1 セッションあたり、規格値）である。

<details><summary>根拠</summary>

- streamer は 1 プロセスで N サイトを束縛できる: `cmd/rokuban/server.go`

</details>

#### ライブのパッケージングを MediaMTX に委ねる形

ライブのパッケージングを MediaMTX に委ねる形（opt-in）では、MediaMTX と publisher を同じコンテナに置く。

publisher は `runOnDemand` が子プロセスとして起動する rokuban のコマンドである。したがって MediaMTX のコンテナに rokuban・ffmpeg（VAAPI ならデバイスも）が要り、そこから mirakc に到達できる必要がある。前段の `(site, networkId, serviceId)` の consistent hash と既定 replicas=1 の可逆性は変わらない。

- 未解決: 前段の書き換えを上記の入口の判定基準で表せない。前段は全要求の接頭辞を MediaMTX のパスへ書き換える（[api/media.md](../api/media.md) §「パッケージャは MediaMTX の LL-HLS を選べる形にする」）。標準 Ingress の `Exact` / `Prefix` は書き換えを持たないので、書き換えを担う前段をどこに置くかを決める必要がある
- MediaMTX の HTTP を前段の外へ直接公開しない。アプリに残る唯一のセキュリティ要件である Host ヘッダー検証（[overview.md](../overview.md) §認証）を通らない
- 配信を外に出す利益は、負荷の軽減ではない。現行経路の streamer Pod の CPU は、視聴者 1 人（30 分）で中央値 353m、3 人（60 秒）で 374.5m だった（+6%）。支配的なのはエンコードで、配信負荷は支配的でない

#### 録画配信はセッション親和性を必要としない

録画配信の Service と Ingress には sticky を書かない。録画配信は完全にステートレスで、貼り付けるべき状態が無い。

録画配信は DB からアセットを解決し、標準ライブラリのファイル配信で返す。sticky を書くと、数 GB の Range 読みという最も分散させたい経路で分散されなくなる。X-Accel-Redirect でバイト転送を前段に委ねる構成とも噛み合わない。

原本は置き場ごとに別の Pod が配る（原本は規則しだいで複数の置き場に分かれる。[§4](storage.md) / [docs/storage.md](../storage.md) §5 の 2 階層）。したがって**録画配信の Pod は site 非依存だが、置き場には束縛する**。原本とコマの URL に置き場の名前を持つので、ingress は `/api/media/stores/<store>/` の Prefix で、その置き場をマウントした Pod へ送る。派生物（encoded・サムネイル・シークタイル）は置き場を含まない URL で、どの streamer でも配れる。録画 ID は代理キーなのでサイト間で曖昧にならず、URL に site を持つ必要もない。

再生中に Pod が落ちてもクライアントは Range で再接続して継続する。決めるべきは `terminationGracePeriodSeconds` を進行中の転送を打ち切らない長さにすることだけである。

<details><summary>根拠</summary>

- 録画配信は DB からアセットを解決して配る: `http.ServeContent` / `internal/streamer`
- 録画 ID はサイト間で曖昧にならない: `recordings.id`

</details>

#### ライブ視聴は mirakc の隣、シャード鍵はサービスの同定子

ライブのトランスコードは mirakc と同じサイトで行い、HLS になったものだけをサイトの外へ出す。生 TS は 17 Mbps 連続なので WAN に出さない。

セッションを Pod に貼り付ける代わりに、**前段でサイト・ネットワーク・サービスの組の consistent hash によって振る**。この鍵は既に資源同定の中にある（`/api/sites/{site}/networks/{networkId}/services/{serviceId}/...`。[api.md](../api.md) §ライブ視聴の HLS）。SI の service_id は network をまたぐと一意でないので、鍵も 3 項になる。鍵が資源同定にあるので、レプリカを増やしても URL もクライアントも変わらない。

cookie による affinity は使わない。外部プレイヤー（VLC 等）は cookie を持たない。OSS nginx に `sticky cookie` が無い（nginx-plus の機能）。ingress-nginx の既定 `affinity-mode: balanced` はスケール時に生きている Pod からもクライアントを外す。

同じチャンネルの視聴者は同じ Pod に落ちるので、ffmpeg 1 本・チューナー 1 本を共有する。チューナーは録画と取り合う唯一の共有資源である。これは偶然の利益ではない。鍵をサービスの同定子に取る理由そのものである。

Pod が落ちても、ハッシュの担当が移っても自己修復する。視聴者の再要求が新しい Pod に落ちてそこで ffmpeg が起き、旧 Pod は要求が来なくなるので idle GC がチューナーを解放する。クライアント側にセッションの概念が無いので、見えるのは再バッファリングだけである。

#### 既定を 1 にする根拠と、増やす判定基準

ライブ視聴の streamer は既定を 1 レプリカにする。天井になるのはサイトのチューナー数である。

ライブ 1 本がチューナー 1 本を占有し、残りが録画に使われる。Pod の CPU は天井にならない。

1 サイトのチューナー数ぶんのトランスコードが 1 Pod に収まる間は、増やす理由が無い。収まらなくなったら replica を増やし、前段に `(site, networkId, serviceId)` の consistent hash を設定するだけでよい。URL・クライアント・API は変わらない。この可逆性を保つために実装側で守るのは次の 3 点である。

1. プレイリストとセグメントの URL を固定深さにする。前段が 1 つの nginx 変数で鍵を取り出せる形にする。OSS nginx なら `map` で鍵を取り出し、`hash $live_key consistent;` で振り分ける。`map` は `map $uri $live_key { ~^/api/sites/(?<s>[^/]+)/networks/(?<n>[^/]+)/services/(?<sv>[^/]+)/live/ "$s/$n/$sv"; }` と書く。可変長パスやクエリ文字列に鍵を置くと書けない（ingress-nginx の `upstream-hash-by` で同じキャプチャがどう書けるかは未検証）
2. 同時セッション上限はプロセスローカルであることを前提にする。グローバルな天井はチューナー数であり、その裁定者は mirakc である。「アプリが握る唯一のグローバル上限」を作ると、レプリカを増やした時点で偽になる
3. セッション数のメトリクスは per-process gauge にする。Prometheus 側で sum する。1 Pod の値を全体として読む UI を作らない

要求レートの実測値は、`segment_seconds: 2`・映像プロファイル 1 本・視聴者 1 人で playlist 0.5 req/s とセグメント 0.5 req/s である。`segment_seconds` を 1 へ詰めると 1.4 req/s と 0.7 req/s になる。増えるのは要求数であって、Pod を増やす理由にはならない。ここに記録するのは、セグメント長を短くする判断が要求数を約 2 倍にすることを、スケールの見積もりで読み違えないためである。

#### ライブのセグメントを録画バッファと同じディスクに置かない

ライブ HLS のセグメントは tmpfs に置き、録画バッファと同じディスクには書かない。同じディスクに書くと、視聴が録画を妨げる。

エッジの録画バッファ（mirakc `recording.basedir`）は I/O が飽和するとドロップへ直結し、要求されるのはレイテンシで、絶対帯域は問われない（[§4](storage.md)）。Postgres datadir や encode scratch と分けるのと同じ規則である。

ライブ streamer は `live.segment_dir`（Pod の `live-segments`）に、playlist と直近の segment を保持する。

##### ライブ scratch の容量

scratch の上限は、保持する秒数と同時ライブ数から見積もる。

k8s では `emptyDir: {medium: Memory}` に `sizeLimit` を設定する。ライブが保持するのは `playlist_size × segment_seconds` 秒の窓だけである。容量は窓の秒数 × 全 profile の bitrate の合計 × 同時ライブセッション数 ÷ 8 で見積もる。字幕 rendition を有効にする構成では WebVTT の scratch も加算する。bitrate が bit/s なら結果はバイトである。

同梱設定は 4 セッション分の 12 秒窓を 128Mi に収める。地上波の NHK 総合を 150 秒測った。条件は 720p libx264 veryfast、音声 3 rendition、2 秒 segment である。実測は約 2.2 Mbit/s（2,225 kbit/s）、出力 41,776,725 バイトだった。4 セッション分の見積もりは約 13 MiB で、128Mi は可変 bitrate と管理用ファイルの余裕を含む。

##### sizeLimit は満杯で止まる値として置く

上限はノードのメモリ予算に収め、満杯になったら書き込みが失敗する値にする。Pod を落とす値にはしない。

Kubernetes の [volumes 文書の emptyDir 節](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir) は、`medium: Memory` なら tmpfs を mount すると書く。そこに書いたファイルは、書いた container の memory limit に算入される。同じ節は、サイズ未指定の memory-backed volume はノードの allocatable メモリの大きさになると書く。

参照クラスタでは `sizeLimit: 16Mi` の tmpfs に 32Mi を書くと、16Mi 書いた後に ENOSPC で終了し、Pod は Running のままだった（観察時間は記録していない）。上限超過時の書き込みだけを測定しており、ノード全体のメモリ圧迫による eviction は測っていない。

FFmpeg の実測 peak は 173Mi だったため、1 セッションに 512Mi を見積もる。memory limit は `sizeLimit + 512Mi × live.max_sessions` とし、tmpfs のページを limit の内側に含める。同梱の 4 セッションでは 128Mi + 4 × 512Mi = 2176Mi である。memory request は、普段は空の tmpfs を予約せず、実測 peak × 4 とアプリの 128Mi を足した約 1Gi にする。

##### 原本を配る Pod のメモリ

置き場ごとの streamer は tmpfs を持たない。原本と temp を開いて Range で返し、コマを切り出すときだけ ffmpeg を起動する。

Mac で実バイナリを `--roles streamer` と置き場 1 つで起動し、1440x1080・13 Mbps の MPEG-2 TS（約 100 MB）を配って RSS を 0.2 秒ごとに測った。待機時は 30〜36 MB だった。2 MiB の Range 読みを 8 本並べて 20 秒続けると最大 37 MB、全体の GET を 8 本並べると最大 38 MB だった。コマの切り出しを 4 本並べて 10 回ずつ行うと、子の ffmpeg を含めて最大 196 MB だった。1 本あたり約 40 MB である。

memory request は、常駐量に余裕を見て 128Mi にする。コマの切り出しには同時実行の上限が無い。そこで limit は、1 本が 100 MB まで膨らんでも 8 本並べられる 1Gi にする。Linux の Pod では、スレッド数とページキャッシュの勘定が Mac と違う。Pod での常駐量は測っていない（未検証）。
