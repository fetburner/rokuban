> [operations.md](../operations.md) §5「streamer のスケール」。索引から辿る。

### streamer のスケール

streamer は録画配信とライブ視聴を担い、置き場所もスケールの仕方も別である。ロールは分けず、デプロイのパラメータだけを変える。

ロールを決めるのは「ソケットを持ち続けるか」だけで、mirakc を触るかどうかは判定軸に入らない（[overview.md](../overview.md) §ロール分類の基準）。同じロール・同じバイナリで置き場所を変える点は、`worker.queues` でキューごとに置き場所が決まるのと同じ構造である。

| | 置き場所 | レプリカ | 前段 | イメージ |
|---|---|---|---|---|
| 録画配信 / サムネイル | メディアストレージの隣 | 水平（N） | 素の round-robin | 公式イメージ（ffmpeg を使わないため） |
| 原本の配信（ファイル・TS・コマ） | その置き場のメディアストレージの隣 | 既定 1 | 置き場の Prefix の後ろは素の round-robin | `Dockerfile.full`（コマの切り出しに ffmpeg を使うため） |
| ライブ視聴 | mirakc と同じ LAN | 既定 1（増やしてよい） | 素の round-robin | 公式イメージ（中継は ffmpeg を使わないため） |

単一ホスト名の入口は、標準 Ingress の `Exact` / パス要素単位の `Prefix` だけで Service が一意に決まることを判定基準にする。派生物の配信は `/api/media/recordings`、原本のファイル・TS・コマは `/api/media/stores/<store>` の Prefix で分ける。ライブは有限の site 名ごとに `/api/sites/<site>/networks` を Prefix 化して streamer Service へ振り分け、既存の URL を維持する。

原本は、置き場ごとの Deployment `rokuban-recording-hls` が配る。置き場の media をマウントした Pod だけが原本を読めるので、置き場を追加するときは、その置き場の Prefix と Pod / Service の組を追加する。Pod は要求ごとに DB を引いてファイルを開き直し、要求をまたぐ状態を持たない。そのため replica を増やしても、前段は素の round-robin でよい。

Deployment と Service の名前 `rokuban-recording-hls` は変えない。Ingress・`storage.stores.*.internal_url`・`server.allowed_hosts`・運用者の設定が、この名前で参照するからである。

streamer は 1 プロセスが N サイトを束縛できる。`live.enabled: true` に束縛サイト数の制約は無く、0 サイト束縛（中央の録画配信 Deployment）はライブのルートを持たないだけで他のロールは通常どおり動く。`deploy/k8s/` では中央 streamer と site ごとのライブ streamer を別 Pod として出荷し、overlay が単一 Ingress に site 名を具体化した Prefix を追加する。

WAN に乗せてよいのは、失っても再取得できるストリーム（ingest の pull）だけである。録画ストリームは乗せない（各サイトの mirakc がローカルに書くため）。[recording/reference.md](../recording/reference.md) §mirakc の多段集約と同じ軸である。ライブの中継も WAN に乗せず、LAN の中で見る（下記「ライブ視聴は LAN の中で見る」）。

<details><summary>根拠</summary>

- streamer は 1 プロセスで N サイトを束縛できる: `cmd/rokuban/server.go`

</details>

#### 録画配信はセッション親和性を必要としない

録画配信の Service と Ingress には sticky を書かない。録画配信は完全にステートレスで、貼り付けるべき状態が無い。

録画配信は DB からアセットを解決し、標準ライブラリのファイル配信で返す。sticky を書くと、数 GB の Range 読みという最も分散させたい経路で分散されなくなる。X-Accel-Redirect でバイト転送を前段に委ねる構成とも噛み合わない。

原本は置き場ごとに別の Pod が配る（原本は規則しだいで複数の置き場に分かれる。[§4](storage.md) / [docs/storage.md](../storage.md) §5 の 2 階層）。したがって**録画配信の Pod は site 非依存だが、置き場には束縛する**。原本とコマの URL に置き場の名前を持つので、ingress は `/api/media/stores/<store>/` の Prefix で、その置き場をマウントした Pod へ送る。派生物（encoded・サムネイル・シークタイル）は置き場を含まない URL で、どの streamer でも配れる。録画 ID は代理キーなのでサイト間で曖昧にならず、URL に site を持つ必要もない。

再生中に Pod が落ちてもクライアントは Range で再接続して継続する。決めるべきは `terminationGracePeriodSeconds` を進行中の転送を打ち切らない長さにすることだけである。

<details><summary>根拠</summary>

- 録画配信は DB からアセットを解決して配る: `http.ServeContent` / `internal/streamer`
- 録画 ID はサイト間で曖昧にならない: `recordings.id`

</details>

#### ライブ視聴は LAN の中で見る

エンコード前のライブは、mirakc と同じ LAN の中で見る。中継は放送 TS をそのまま流すので、1 視聴あたり放送のビットレートを使い続ける（地上波では伝送路の上限で約 17 Mbps）。外から見るのは、エンコード済みの録画である。

帯域を下げる変換は持たない。変換を持つと、ffmpeg と、そのセッションと、使われなくなった ffmpeg を止める回収が要る。生の TS を WAN に出さないことは、変換ではなく、見る場所を LAN に限ることで守る。

#### ライブの streamer は状態を持たない

ライブの streamer は状態を持たないので、前段は素の round-robin でよい。天井は Pod の数ではなく、mirakc のチューナー数である。

中継は 1 リクエストで閉じ、要求をまたぐ状態を持たない。どの Pod に落ちても同じ中継を開くので、Pod に貼り付ける理由も、前段でサービスごとに振り分ける理由も無い。同じサービスを複数の視聴者が見るときにチューナーを共有するかは、mirakc が決める（[api/media/live.md](../api/media/live.md) §チューナーの共有）。

既定は 1 レプリカにする。ライブ 1 本がチューナー 1 本を占有するので、Pod より先にチューナーが尽きる見込みである（1 Pod で中継できる本数の上限は測っていない）。増やすときは replica を足すだけで、URL・クライアント・前段の設定は変わらない。

#### streamer の Pod のメモリ

streamer の Pod は tmpfs を持たない。メモリの予算は、配るものごとに実測して決める。

##### 原本を配る Pod のメモリ

置き場ごとの streamer は tmpfs を持たない。原本と temp を開いて Range で返し、コマを切り出すときだけ ffmpeg を起動する。

Mac で実バイナリを `--roles streamer` と置き場 1 つで起動し、1440x1080・13 Mbps の MPEG-2 TS（約 100 MB）を配って RSS を 0.2 秒ごとに測った。待機時は 30〜36 MB だった。2 MiB の Range 読みを 8 本並べて 20 秒続けると最大 37 MB、全体の GET を 8 本並べると最大 38 MB だった。コマの切り出しを 4 本並べて 10 回ずつ行うと、子の ffmpeg を含めて最大 196 MB だった。1 本あたり約 40 MB である。

memory request は、常駐量に余裕を見て 128Mi にする。コマの切り出しには同時実行の上限が無い。そこで limit は、1 本が 100 MB まで膨らんでも 8 本並べられる 1Gi にする。Linux の Pod では、スレッド数とページキャッシュの勘定が Mac と違う。Pod での常駐量は測っていない（未検証）。

##### ライブの streamer のメモリ

ライブの streamer は、測った 8 本までは、中継の本数を増やしてもメモリがほとんど増えなかった。中継は mirakc から読んだ分をそのまま書き出し、溜めないためである。予算は request 64Mi・limit 128Mi にする。

偽の mirakc が 1 本 24 Mbps を実時間で配り、ffmpeg の無い Linux コンテナ（arm64）で streamer ロールに中継させた。プロセスの VmHWM は、待機時 27.0 MiB、1 本を 60 秒で 28.8 MiB、8 本同時に 120 秒で 30.9 MiB だった。8 本とも 24 Mbps で最後まで届いた。

request は 8 本同時の実測の約 2 倍、limit は約 4 倍に取る。実 mirakc・実放送での常駐量は測っていない（未検証）。
