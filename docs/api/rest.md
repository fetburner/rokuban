> [docs/api.md](../api.md)（索引）の分割本文。REST API の設計判断だけを置く。**パス・パラメータ一覧・enum・既定値の権威は openapi.yaml** であり、ここには書き写さない。

## REST API（OpenAPI ファースト・コード生成・後方互換）

予約・ルール・録画一覧などの CRUD と検索はすべて REST API で提供する。**OpenAPI 定義を唯一の権威**とし、クライアント・サーバー双方のコードを生成する。

### コード生成パイプライン

REST API の型は、OpenAPI 定義から TypeScript 側と Go 側の両方へ生成する。

TypeScript 側は orval で、型付きクライアント（TanStack Query フック）を生成する。Go 側は oapi-codegen で、ハンドラの型を OpenAPI 定義から導出する。

### 契約の保護

破壊的変更は生成物の差分として CI で検知する。運用開始後は API の後方互換を保ち、**運用開始前は保たない**。

運用開始後に保つのは、UI と API のデプロイタイミングがずれうるためである（参照: [frontend.md](../frontend.md) のアセット配信）。運用開始前に保たないのは、互換のための分岐が「おかしくなったときに気付けない」形（旧パラメータが気づかないうちに無視され全件が返る等）で残り続けるからである。外から見える資源同定（パス・識別子・クエリパラメータ）を直す機会は運用開始前しかない。

<details><summary>根拠</summary>

- 将来への先払いは高い方（外から見える資源同定）から: 不変条件 11

</details>

### エンドポイント設計の規約

API のパスはルート相対にし、資源のパスに site を含めるかは、その資源の存在と状態が特定の 1 つの site の観測に閉じるかで決める。件数や種類名では決めない。複数 site を 1 つの応答にまとめるのは、構造的に site をまたぐ資源に限り、運用上便利という理由では例外にしない。

#### パスの形

API のパスはドメインを含まないルート相対にする。絶対 URL のビルダーは先回りで作らず、必要になった時点で単一ビルダーへ一元化する。

ルート相対にするのは、CDN / リバースプロキシ構成で CORS 不要・実行時コンフィグ注入不要とするためである。現状 Rokuban には絶対 URL を生成している箇所が無く（API・webhook ペイロードともルート相対のみ）、無い箇所にビルダーを作る理由が無い。絶対 URL 生成を散らばせると、後からホストや接頭辞の書き換えを効かせられない。

<details><summary>根拠</summary>

- ルート相対のパス: `/api/*`
- ビルダーを先回りで作らない: 不変条件 11

</details>

#### site をパスに含める判定基準

site をパスに含めるかは、資源の存在と状態が特定の 1 つの site の観測に閉じるかで決める（[スキーマ](../schema.md) §1-5）。件数や種類名では決めない。同じ種類でも、site 非依存 worker が書く行は site を含めない。

判定の入力は資源のあるべき形であり、現行レスポンスからパスを正当化しない。現状の形を根拠にすると、判定基準が何も条件しなくなる。

集合を返す操作も同じ基準に従う。mirakc の record や、その site の EPG に存在するかで決まる programId は、単体・一覧とも site をパスに含める。site に束縛されない資源は、パスに固定せず、絞り込み条件か応答本体で指定する。

<details><summary>根拠</summary>

- 番組・意図・上書きの形は site をパスに含める: `/api/sites/{site}/programs/{programId}...`
- site に束縛されない資源の例（rokuban 採番の id）: `recordings.id`
- 資源の site 境界は観測の範囲で決める: 不変条件 1、11

</details>

#### 複数 site を 1 応答に集約する場合

複数 site を 1 応答に集約するのは、資源が構造的に site をまたぐ場合に限る。例えば予約と容量超過は、各要素が site に属しながら全 site を集約する。

例のパスは `GET /api/reservations` と `GET /api/capacity/overages` である（下記「録画一覧」の「既定は全サイトを返す」）。

#### 検索の複数 site 集約

検索は構造的な複数 site 集約に当たり、site を横断して、結果の各行が実際にマッチした site を運ぶ。絞り込みは 1 つの条件に一本化する。

ルールはマッチした全 site で評価され、site ごとに 1 予約を作る（[ruler](../recording/ruler.md)「サイトの扱い」の N 予約）ので、結果は site で畳まない。パスには site を置かず、パスによる既知 site の検証もしない。

<details><summary>根拠</summary>

- 絞り込み条件（空 = 全 site）: `sites`
- 検索のパスは site を置かない: `/api/programs/search`、`{site}`

</details>

#### site レジストリと存在しない site

api プロセスは特定の site に束縛されず、1 プロセスが全 site を処理する。存在しない site への読み取りは 404、書き込みは 400 を返す。

site の権威は設定の site レジストリである。site の一覧（`GET /api/sites`）は存在する site だけを返し、mirakc の URL は含まない。

<details><summary>根拠</summary>

- site レジストリ: `config.mirakcs`
- 存在しない site への書き込み: POST / PUT / PATCH / DELETE が 400

</details>

#### 書き込みの宛先とする id

導出行が作る id は、書き込みの宛先にしない（[invariants.md](../invariants.md) §9「identity」）。

<details><summary>根拠</summary>

- 導出行の id を宛先にしない: 不変条件 9

</details>

#### サーキットブレーカーの再開

サーキットブレーカーの再開も、site をパスに含めるかの判定基準に従う。資源ごとの分類で決まり、種類名による分類は採らない。

site の範囲の名前は `POST /api/sites/{site}/breakers/{name}/resume` に分ける。置き場の範囲の名前は `POST /api/stores/{store}/breakers/{name}/resume` に分ける。`store` は `config.storage.stores` の名前で検証する。

<details><summary>根拠</summary>

- site の範囲の名前: `ruler_deletes` / `reconcile_total_loss`
- 置き場の範囲の名前: `delete_reconcile`
- 範囲の分類の判定: `internal/breaker.ScopeKindFor`

</details>

### 機能の有効/無効は能力 API で観測する

**フロントは、機能の有効・無効を能力 API が返す真偽値の集合で観測する。** 応答に基づいて入口を出し、設定値や実行時に使えるかどうかは取得しない。

#### 能力 API を置く理由

無効な機能への入口を出さない判断は、サーバーの応答に頼る。

フロントは config を読めない（api ロールは設定ファイルを配らない）。`live.enabled` のように「無効ならその機能への入口ごと出したくない」設定がある。`live.enabled: false` のときも主ナビに「ライブ」が出続け、プレイリストの URL が SPA フォールバックの HTML 200 を返していたため、利用者には無効な機能に見えず、正しく動かない再生に見えていた。

<details><summary>根拠</summary>

- フロントが config を読めない: 不変条件 1

</details>

#### 能力 API の契約

能力 API が返すのは、入口を出してよいかだけである。設定値そのものは返さない。フィールドはすべて必須にする。欠けた項目を「未対応の古いサーバー」と読むか「無効」と読むかをフロントに判断させると、判断が入口ごとにばらけるためである。

config のキー名・値・ffmpeg のパス・プロファイル定義は載せない（`GET /api/encode-profiles` / `GET /api/sites` と同じ規律）。ビルド時フラグにもしない。実行時 config で on/off する設計と食い違い、同じ SPA アセットがどの構成にも配れるという前提を成り立たなくする。

<details><summary>根拠</summary>

- 能力 API: `GET /api/capabilities`

</details>

#### 「有効」の意味

能力 API の「有効」は、今すぐ使えることを意味しない。設定で有効という事実だけを表し、実行時の状態は従来どおり当該 API のエラーとして出る。

`live: true` でも、streamer が動いていない / チューナーが埋まっているといった状態は、当該 API の 404 / 503 になる（[frontend/live.md](../frontend/live.md)）。

#### 能力の値とロール

能力の値は、プロセスのロールに依存させない。

生成ルートはロールで絞られず、api ロールを持たないプロセスでも能力 API は生える。そのため注入を api ロールの分岐に置くと、同じ config の別プロセスだけが違う答えを返す。site のレジストリとメトリクスのレジストリを無条件に渡しているのと同じ理由である。

<details><summary>根拠</summary>

- 能力 API のルート: `/api/capabilities`
- 無条件に渡すもの: `cmd/rokuban/server.go` は `Sites` / `MetricsRegistry` を無条件に渡す

</details>

#### API パス配下の未マッチの扱い

API パス配下で一致するルートが無いリクエストは、SPA に落とさず JSON の 404 にする。SPA に落とすと「無い」が 200 の HTML になり、プレイリストを probe するような、取れたかで判断するクライアントが成功と誤認するためである。

ライブに限らず、登録されないルート全般（api ロール単独の `/api/events` など）に効く。末尾スラッシュ無しの `/api` も同じ扱いにする。末尾 1 文字で 404 と HTML 200 に分かれると、この規則を覚えていられない。ナビを消すだけではディープリンクの再生は動かないように見え、404 化だけではナビは残る。能力 API とこの 404 は、片方だけでは足りない。

<details><summary>根拠</summary>

- 未マッチを SPA に落とさない: `internal/api/spa.go`（対象は `/api/` 配下）

</details>

### EPG の読み取り

番組は開始と終了の時間窓で引き、ページネーショントークンを持たない。番組は軽い一覧用の形と詳細用の形に分け、フィールド選択は入れない。予約状態はサーバーで結合せず、クライアントが予約を別に取って結合する。

番組リスト UI とグリッドの両方が、この API を使う。

#### 時間窓がカーソル。ページネーショントークンを持たない

番組一覧は、開始と終了の時間窓で引き、ページネーショントークンを持たない。トークンが解く問題が無いためである。

窓は `start` / `end` で指定する。一覧でも site をパスに残すのは、EPG 射影の存在がその site の観測に閉じているためである（§エンドポイント設計の規約の判定基準）。`GET /api/sites/{site}/programs` が、この窓で引く API である。

トークン方式を採らない理由は 3 つある。第一に、データ量に上限がある。EPG はローリングウィンドウで、実測 8 日分 2680 件（GR のみ 7 チャンネル）なので、「ページ 500」が原理的に発生せず、ページネーションが解決する問題が存在しない。第二に、トークンの中身が時間窓の言い換えになる。安定ソート鍵を opaque token に包むと、日付ディープリンクができず、キャッシュも効かなくなるだけである。第三に、プロジェクションが 10 分ごとに全量書き換わる。カーソルが指していた番組が消えているケースを常に扱う必要が出るが、時間窓なら「同じ窓 → 常に同じ完全な結果」で、クエリキーが自然に決まり EPG の churn にも強い。

窓の最大幅を超えたら 400 を返し、無言の切り詰めはしない（切り詰めると「全部取れた」と誤解される）。窓の重なり判定・幅の上限・`service=<Service.id>` の複数指定は openapi.yaml の description が権威である。

<details><summary>根拠</summary>

- 安定ソート鍵: `(start_at, network_id, service_id)`

</details>

#### サービス一覧は `hasPrograms` を足すが、それでは絞らない

サービス一覧は、番組を持つかどうかのフラグを各サービスに足すが、そのフラグでは行を絞らず、番組の無いサービスも全件返す。ルール作成や検索の画面が、いま番組の無い局も選べる必要があるためである。

`Service.hasPrograms` は、EPG プロジェクション全体（表示中の時間窓ではない）にそのサービスの番組が 1 件でもあるかを表す。時間窓に依存させないのは、フロントのチャンネル絞り込み候補をこのフラグから作るためである（[frontend.md](../frontend.md)）。候補が時間窓や絞り込み選択に依存すると、「1 局に絞ると他局へ切り替えられなくなる」「ページを読み込むほど候補が増える」という不具合が出る。

絞らないもう 1 つの理由は、このエンドポイントが「EPG プロジェクションのサービス一覧」であることである。射影に居るが番組ゼロのサービスも定義上の正当な構成員なので、絞ると一覧の名前が実体と食い違う。サービスを選ぶのは、ルールの新規作成フォームと検索画面（`/search`）である。

#### 一覧と詳細で形を分ける（段階的開示）

番組は、軽い一覧用の形と、詳細用の形に分ける。UI は行を展開したときに詳細を取る。

一覧は `ProgramListItem`（軽い形）、詳細は `Program`（extended / video / audios 込み）である。EPG 射影の列は UI 完全形で、出演者等の長い項目が数 KB あり、全列返すと 1 日分 335 行で 1.5 MB になる。一覧用の軽い列だけなら約 85 KB/日で済む。

<details><summary>根拠</summary>

- 全列は重い: `epg_programs` の `extended`（出演者等）が数 KB

</details>

##### フィールド選択

番組の応答には、必要な項目だけを選ぶフィールド選択を入れず、形を名前付きで少数だけ用意する。

フィールド選択を入れると、生成される型が実質 `Partial<T>` に劣化して、OpenAPI + コード生成の利点が消える。TanStack Query のドキュメントキャッシュも分裂する（フィールドセットが違うと別エントリになる）。GraphQL を却下した論拠「クライアントは 1 つで、必要なクエリの形はすべて既知」に従う。形が 4 つ 5 つと増えて組み合わせ爆発の兆候が出たら、それが GraphQL を再検討するシグナルであり、`?fields=` を再検討なしに足して済ませる話ではない。

#### 予約状態は番組と結合しない

番組リストの各行に予約済みを出すために、サーバーで番組と予約を結合することはしない。予約を別に取り、クライアント側で結合する。予約と番組でキャッシュの寿命が違うためである。

`ProgramListItem` へ `reservationId` を持たせる（サーバーで JOIN する）形を採らない理由は、ほかに 2 つある。サーバーで JOIN すると、1 件予約するたびに SSE で番組リスト全体を invalidate することになるが、分けておけば予約クエリだけ捨てれば済む。予約は数十件なので、`/api/reservations/schedule` を別に取るクライアント結合は Map 1 つで済む。

### 予約画面の一覧

予約画面は一覧の行を描く項目だけを全予約について 1 回で取る。ページ分割はしない。番組表や検索などは、次の節の予約の形を使う。

予約画面は `GET /api/reservations/compact` を使う。`GET /api/reservations` の契約は変えない。

`grouping=series` のときだけ、全予約の実効シリーズを求める。`grouping=time`（既定）は分類ルールと EPG を読まず、`series` は常に null で返す。この null は「シリーズが無い」ではなく「評価していない」である。

件数とルール別の件数はクライアントが全予約から数え、要確認もクライアントが全予約について判定する。パラメータと項目は OpenAPI に記載している。 [API 定義](../../openapi.yaml) · [計測結果](../data/reservation-list-benchmark.md)

<details><summary>根拠</summary>

- 詳細を 200 件ずつ取る案を測ると、日付表示の初回応答は全予約の項目を含み、約 482 kB だった。
- 日付表示の短縮（全件の 25.9 ms から 5.9 ms。並列 1 の p50）は、分割ではなく分類を省いたことによる。分類を含む SQL は 27.4 ms、含まない SQL は 1.5 ms だった。
- 新しい経路の計測: [reservation-list-benchmark.md](../data/reservation-list-benchmark.md)

</details>

### 番組表・ホーム・検索の予約

ホーム・番組表・検索・ライブ・ルール・容量見込みは、予約を番組や時間帯と突き合わせる項目だけを全予約について 1 回で取る。どの画面も実効シリーズを使わない。

これらの画面は `GET /api/reservations/schedule` を使う。分類ルールと EPG を読まないので、分類ルールの本数に応答時間が左右されない。

返す形は `ReservationScheduleItem` で、`series`・`overrides`・`createdAt`・`updatedAt`・`dedupSimilarity` を項目ごと持たない。null で埋めないので、受け取った側が「シリーズが無い」と取り違えることはない。

`dedupMatchRecordingId` は持つ。ルール画面は予約の件数を予約画面と同じ判定（`reservationVerdict`）で数える。この判定は `dedupMatchRecordingId` の有無で skip の理由を「重複」と「除外」に分ける。いまの件数は両者を区別しないが、この項目が無いと重複の予約が「除外」と判定される。

`keepOriginal` は `Reservation` に無い項目で、実効の保持の方針を返す。容量見込みが、原本を消す設定の予約を派生物と原本の一時的な山で数えるのに使う。取り込みが録画ごとに凍結するのと同じ規則で決める。

ページ分割はしないので、件数や警告は全予約から数えてよい。`GET /api/reservations` の契約は変えない。

クエリキーは `/api/reservations/schedule` で、SSE・再接続・60 秒の定期取得は `/api/reservations` の接頭辞として一緒に取り直す。予約の操作、ルールの有効切り替え、予約への復帰の直後は、このキーも指定して取り直す。[API 定義](../../openapi.yaml)

<details><summary>根拠</summary>

- 予約 2,000 件・予約外の EPG 134,000 件・分類ルール 50 本で 3 回測った。全項目の一覧の HTTP 中央値は 48.0〜52.9 ms、この形は 14.1〜14.6 ms だった。
- 同じ条件で、50 ms を超えた要求は 120 回中 40〜75 回から 1〜5 回に減った。
- 分類ルールが 0 本のときも、全項目の一覧の 24.3〜26.0 ms に対し 13.0〜14.5 ms だった。応答は 652 kB から 430 kB（gzip 後 33 kB から 25 kB）になった。
- 計測は `internal/api/reservation_series_bench_test.go` の HTTP 区間で、両方を交互に 120 回ずつ GET した。

</details>

### 録画一覧: 絞り込み + キーセットページング

録画一覧は、既定で全サイトの録画を返す。site の指定は読み出しの絞り込みであって、プロセスの束縛ではない。

`GET /api/recordings` の絞り込みパラメータ・キーセットカーソルの使い方・既定値と上限は openapi.yaml の `listRecordings` の description が権威である。ここには openapi.yaml に載らない判断だけを残す。

#### 既定の対象 site と絞り込み

既定は全サイトを返す。site を service の識別子に混ぜず、全軸を「軸内は OR、軸間は AND」に揃える。

api は不変条件 1 により site に束縛されず、1 プロセスがレジストリの全 site を扱うので、既定を全サイトにできる。予約一覧と容量超過も同じ形（全サイトを返し、各要素が `site` を持つ）である。これは §エンドポイント設計の規約の判定基準が名指す唯一の例外（複数 site の要素を意図して 1 応答に集約する）であり、要素自体は site に閉じている。

`?site=` が絞り込みであって束縛でないのは、束縛がプロセスがどの mirakc に触れるかの話で、絞り込みは読み出しの述語にすぎないからである。不変条件 1 とは別の軸になる。site を `service` に混ぜると、「あるサイトの録画を全部」がチャンネルの列挙でしか表せず、`service` だけが他の軸と違う意味論（組の選言）を持つことになる。

#### ストレージ残量の取得

ストレージ残量は mirakc site の軸に属さず、置き場ごとに観測する。

`GET /api/storage` は各置き場の `storage_sync` 観測を返す。`storage.media_dir` は FS 置き場の root を省略したときに使う既定値で、唯一のアーカイブを表すとは限らない。詳細は [docs/storage.md](../storage.md) §5「残量の観測」にある。

#### ごみ箱でのカーソル軸

ごみ箱を指定しても、カーソルの軸は番組開始時刻の降順のままにし、削除時刻の降順にはしない。カーソルの意味がごみ箱のフラグで変わると、同じパラメータが違う軸を指して契約が破綻するためである。

一覧・ごみ箱を 1 つのキーセット契約に統一するため、`trash` によってカーソル軸が変わる形は採らなかった。`before` / `beforeId` の意味が `trash=true` かどうかに依存すると、同じパラメータ名で違う軸を指すことになる。1 エンドポイントの前提が別のフラグの値で変わるのは、形をモード分岐させる代償の方が大きい（不変条件 11）。

ごみ箱 UI で「最近捨てたものが上」が要る場合は、フロント側で `deletedAt` により再ソートする（1 ページ内なら安価。ページを跨いだ再ソートが要るなら別途検討）。従来のごみ箱一覧の削除時刻降順からの意図的な変更であり、戻さない。

<details><summary>根拠</summary>

- カーソル軸: `program_start_at` 降順
- 採らなかった軸: `deleted_at` 降順

</details>

#### 動的 WHERE ビルダ（sqlc の静的クエリにしない）

録画一覧の WHERE は、指定された条件だけを追加する動的な形で組み立て、sqlc の静的なクエリにはしない。静的に全軸分を並べると、選択条件でも汎用述語が残り、索引が使われないことがあるためである。

ルール評価のクエリ組み立てと同じく、値を積んでプレースホルダを返す方式（録画一覧では `Dialect.Arg`）で WHERE を組む。条件を指定されたときだけ SQL に含めるので、最初の plan は入力された条件に応じた形になる。

通常一覧とごみ箱は同じ組み立てを使う。棚の絞り込みも条件部分を共有するが、ページング・並び順・番組ハブは一覧だけの軸なので共有しない。静的な形との速度差は無かったが、条件の修正を両方へ反映するために共有する。

<details><summary>根拠</summary>

- WHERE の組み立て: `internal/store/recordingsql` の `List`
- 通常 / ごみ箱一覧の実行経路: `internal/store/pgstore/recordingquery.go` の `Recordings.List`
- 全軸分の汎用述語が `q` のような選択条件でも残る: `($n IS NULL OR ...)`、`$n IS NULL OR ...`
- q 検索の式 GIN index: `recordings_title_trgm`、`recordings_description_trgm`
- 棚と一覧で共有する条件部分: `internal/store/recordingsql` の `FilterClauses`
- 静的な形との速度差を測った数値を doc コメントに持つ: `internal/store/pgstore/recordingquery.go` の `buildRecordingShelvesQuery`
- 値を積んでプレースホルダを返す方式の WHERE builder: `internal/store/pgstore/rulesql.go` の `arg`、`internal/store/recordingsql` の `Dialect.Arg`

</details>

##### プリペアド文キャッシュと再計画

録画一覧と棚のクエリは、ドライバの既定のプリペアド文キャッシュを使わず、毎回再計画する実行方式を指定する。既定のままだと、6 回目以降に一般計画へ切り替わって極端に遅くなることがあり、動的 WHERE だけではこの劣化経路が残るためである。

ドライバは SQL テキストごとに名前付きのプリペアド文をキャッシュし、PostgreSQL PREPARE の規則により、6 回目以降に custom plan から generic plan へ切り替わることがある。generic plan は bind 値を見ず、trgm 式の索引が選ばれない可能性がある。実測では 6 回目の実行が 0.7ms から 290ms になった。

再計画を選ぶのは、絞り込みの組み合わせごとに SQL テキストが変わり、キャッシュを維持する利点が薄いためである。これは汎用述語による劣化とは別に塞ぐ。

<details><summary>根拠</summary>

- unnamed 再計画を指定する箇所（一覧と棚の両方）: `Recordings.List` / `Recordings.Shelves`、`pgx.QueryExecModeExec`
- named statement の既定: `QueryExecModeCacheStatement`
- 汎用述語による劣化: `($n IS NULL OR ...)`

</details>

##### SELECT リストの EXISTS に OFFSET 0 を置く

録画の一覧と単体取得では、存在を判定する副問い合わせを、返す行ごとに実行する形に固定する。固定しないと、返す行数に関係なく、原本と録画の同期記録の全行を毎回走査する計画が選ばれるためである。

固定するには、SELECT リストに並ぶ `EXISTS` の副問い合わせの末尾に `OFFSET 0` を置く。結果は変わらない。

PostgreSQL は、外側の行に相関する `EXISTS` を 2 通りに実行できる。1 つは、外側の 1 行ごとに副問い合わせを引く形である。もう 1 つは、副問い合わせを外側と切り離して全件を 1 回実行し、結果をハッシュ表で引く形である。実測した計画では、外側の行数の見積もりが `LIMIT` を掛ける前の 56,150 行で、後者が選ばれていた。一覧が返すのは 50〜200 行である。`OFFSET` のある副問い合わせは後者の候補にならない。

録画 73,000 行で測ると、50 件の取得に掛かる DB の時間は、`OFFSET 0` を置かない形が 90.4 ms、置いた形が 7.1 ms だった。200 件では 103.8 ms と 20.1 ms である。置かない形で全件を走査していたのは、計測済みの原本の判定（約 65 ms）、`record_sync` の 2 つの判定（約 10 ms）、原本の有無の判定（約 4 ms）である。走査する行数は録画の総数に比例する。

SELECT リストに `EXISTS` を足すときも `OFFSET 0` を置く。MySQL の実装には置かない。MySQL は SELECT リストの副問い合わせを返す行ごとに実行し、録画 5,000 行と 20,000 行で 50 件の取得はどちらも 3.0 ms だった。

置き忘れや計画の変化で全件の走査が戻ったことは、測定用のテストで検出する。小さなテスト用の DB では `OFFSET 0` を外しても行ごとの実行が選ばれ、通常のテストは落ちないためである。テストは棚の測定ハーネスの 73,000 行の seed に、全録画の `record_sync` と CM 検出とチャプターの所有、全原本の計測記録と 4 PID 分のドロップ集計、全 encoded の区間の指定を足す。一覧の 50 件・200 件と単体取得を `EXPLAIN (ANALYZE)` し、走査ノードが読んだ行数を表ごとに足す。1 万行以上ある表を、返す件数 × 20 行に 1,000 行を足した数を超えて読むと落ちる。

一覧のページは、原本のある録画と encoded だけの録画が半分ずつ入るように選ぶ。原本・encoded の 1 件ごとに引く副問い合わせ（コピーを選ぶ関数、計測記録、区間の指定）は、資産の無い録画のページでは一度も実行されず、そこに全件の走査が入っても読んだ行数に出ないためである。SELECT リストの `EXISTS` のハッシュ化は返す行によらず表の全行を読むので、どちらのページでも検出できる。返す行がこれらの経路を通ったことは、該当する表の読んだ行数が 0 でないことで確かめる。

検出できるのは、seed が 1 万行以上を入れた次の 9 表を全件走査する退行だけで、行の無い表や 1 万行に満たない表への `EXISTS` や JOIN の退行は検出しない。

- `recordings`・`media_assets`・`media_asset_copies`・`label_rule_hits`（棚のハーネスが入れる）
- `record_sync`・`media_asset_ts_scans`・`drop_stats`・`recording_cm_detections`・`recording_chapter_ownership`（一覧の seed が足す）

判定に読んだ行数を使うのは、計画の形と実時間が、DB の版・統計・機械で変わるためである。正常な計画は表ごとに 1 件あたり十数行以内を読み、この seed の変異では全件の走査が 6 万行以上を読む。上限は、この 2 つの間に置く。1 万行に満たない表は検査しない。分類ルールや視聴済みの印のような小さな表は、返す 1 件ごとに全行を読むほうが安いとプランナが選ぶためである。

テストは、ストアが送った文から `OFFSET 0` を外した変異も同じ方法で測り、一覧で上限を超えることを要求する。超えなければ、seed や DB の版が退行を再現できず検査が意味を失ったとして落ちる。単体取得は 1 行なので、変異でも行ごとの実行が選ばれ、この seed では退行を再現しない。

測定用のテストは、棚のハーネスと同じ環境変数を渡したときだけ動き、通常の CI では動かない。実行は PostgreSQL 16.2（手元の Mac）で 12〜15 秒ほどである。渡した DB は、録画と分類ルールの表が `TRUNCATE ... CASCADE` で空になり（外部キーで録画に連なる表の行も消える）、seed が作り直されるので、専用の DB が要る。

<details><summary>根拠</summary>

- `OFFSET 0` を置く箇所: `internal/store/pgstore/recordingquery.go` の `recordingGroupColumns`
- `OFFSET` のある副問い合わせをハッシュ化の候補にしない: PostgreSQL の `src/backend/optimizer/plan/subselect.c`、`simplify_EXISTS_query`
- 測定の条件: 棚の測定ハーネスの seed（`internal/api/shelves_bench_test.go`）に、全原本の計測記録と全録画の `record_sync` を足した。`status=finished` で絞り、2 つの形を同じ接続で交互に 60 回実行し、11 回目以降の中央値を取った。PostgreSQL 16.2、Apple M3 Max。計測スクリプトはリポジトリに入れていない
- 2 つの形が返す行: 同じ測定で全列が一致した
- PostgreSQL 18.6（Docker、2 CPU）での同じ測定: 50 件が 65.7 ms と 7.0 ms、200 件が 77.2 ms と 19.2 ms
- MySQL の測定: MySQL 9.7（Docker、2 CPU）、`EXPLAIN ANALYZE` で SELECT リストの副問い合わせが `dependent` と表示され、50 行ぶんだけ実行される
- 退行を検出するテスト: `internal/api/recording_query_scan_bench_test.go` の `TestRecordingQuery_ScanVolumeBenchmark`。環境変数は `ROKUBAN_BENCH_DATABASE_URL`
- テストが送る文: ストアが実際に送った文を `pgx.QueryTracer` で捕まえて使う。SQL を写さない
- 読んだ行数の数え方: (`Actual Rows` + `Rows Removed by Filter` + `Rows Removed by Index Recheck`) × `Actual Loops` を、`Relation Name` ごとに足す
- 測定の環境: PostgreSQL 16.2（Postgres.app、macOS・Apple M3 Max の手元）。一覧は 60,026 番より前の 50 件と 60,101 番より前の 200 件で、単体取得は 1 番（原本）と 62,500 番（encoded）
- 一覧 50 件が読んだ行数: `recordings` 150・`media_assets` 175・`media_asset_copies` 125・`record_sync` 100・`drop_stats` 100 行。`recording_cm_detections` 100・`recording_chapter_ownership` 50・`media_asset_ts_scans` 25・`media_asset_cuts` 25 行も読んだ。200 件は、上の 9 表はどれもちょうど 4 倍だった
- `OFFSET 0` をすべて外すと、50 件は `media_assets` 191,050 行・`record_sync` 146,000 行・`media_asset_ts_scans` 61,975 行を読んだ。`recording_cm_detections` は 73,050 行、`recording_chapter_ownership` は 73,000 行を読んだ。200 件は、`media_assets` が 191,425 行、`recording_cm_detections` が 73,200 行で、ほかの表は 50 件と同じだった
- SELECT リストの `EXISTS` は 6 か所ある。`OFFSET 0` を 1 か所だけ外しても、一覧の 50 件・200 件はどれも上限を超えて落ちた（`recordingquery.go` を一時的に書き換えて測った。`cm_detected` と `chapters_owned` を含む）
- 単体取得が読んだ行数: 1 番は `media_assets` 11・`media_asset_copies` 4・`record_sync` 2 行である。62,500 番は `media_assets` 5・`media_asset_copies` 1・`media_asset_cuts` 1 行である。`OFFSET 0` を外しても変わらない
- 上限との距離（200 件）: 上限は 5,000 行である。正常な計画の最大は `media_assets` の 700 行（上限の 14%）で、全件の走査の最小は `media_asset_ts_scans` の 61,975 行（上限の 12 倍）である
- PostgreSQL 16.15（Linux x86-64、4 CPU）での実時間: ページを選び直す前の値である。降順の先頭（資産の無い録画）を、ストアの経路で各 30 回測った。中央値は 50 件 5.4 ms、200 件 9.9 ms、単体 0.35 ms で、最大は 10.7 ms、50 ms を超えた回は無い。選び直したページでは再測定していない
- 1 万行に満たないため検査しない表の例: `label_rules`（50 行）、`recording_watched`（200 行）、`media_asset_cuts`（5,000 行）。視聴済みの印を 60,000 行にすると、一覧は主キーの索引で引き、50 件ぶんだけ読む

</details>

##### 一覧と単体取得は全項目を読む

REST の録画一覧と単体取得は、ストアの全取得グループを読む（[録画の取得グループ](../data/recording-groups.md)）。応答の 1 件は全項目を持つので、一部のグループだけを読んだ行は応答に変換せずエラーにする。

ホームの時間軸は、録画中・完了・失敗の 3 本を 200 件ずつ引き、基本情報とドロップの集計しか使わない。ドロップだけを読むと、3 本とも DB の時間が全項目の 0.09〜0.15 倍になる。時間軸はこの読み方を、一覧とは別の名前付きの形で使う（次の「ホームの時間軸は名前付きの形で読む」）。

全項目を読む単体取得は、グループを分ける前と比べて遅くなっていない。全グループを選ぶと、分ける前と同じ列・JOIN・副問い合わせの 1 本の SQL になるためである。

時間軸の 3 本は、上の全件走査の測定用テストで、ドロップだけを読んだときに読んだ行数を同じ上限で検査する。全項目との時間も交互に測って出力するが、判定には使わない。

<details><summary>根拠</summary>

- 時間軸の要求: `web/src/pages/home-data.ts`。`status` ごとに `limit` 200、完了と失敗は窓の 24 時間前から
- 測定の条件: 全件走査の測定用テストの seed、PostgreSQL 16.15（Linux x86-64、4 CPU）、同じ機械の上のクライアント（往復は 0.1 ms 未満）。完了は原本とドロップ集計がそろった 48 時間（2,880 件）を窓にし、失敗は失敗が集まる末尾の 48 時間を窓にした。録画中と失敗の窓には原本が無く、ドロップ集計は空振りする
- DB の時間（`EXPLAIN (ANALYZE)` の計画と実行の和、各 20 回の中央値）: 分ける前の全項目は、録画中 11.7〜12.7 ms、完了 13.7〜14.1 ms、失敗 13.6〜13.8 ms。ドロップだけは録画中 1.2 ms、完了 1.7 ms、失敗 2.0 ms
- ストアの経路の実時間（各 50 回の中央値）: 全項目 10.3〜11.9 ms に対し、ドロップだけは 1.7〜2.3 ms。最大はドロップだけで 3.3 ms、全項目で 27.4 ms。50 ms を超えた回は無い
- 詳細の比較: 分ける前と後を 3 回ずつ交互に、各 200 回の実時間と 30 回の DB の時間を測った。単体取得の DB の時間の中央値は、分ける前 2.3〜2.7 ms、後 2.3〜3.3 ms。実時間は前 0.31〜0.48 ms、後 0.32〜0.52 ms。後の高い値は 3 回のうち 1 回だけで、同じ回は時間軸の全項目も揃って遅く、機械の揺れと見た。50 ms を超えた回は無い
- 時間軸の検査と時間の出力: `internal/api/recording_query_scan_bench_test.go` の `TestRecordingQuery_ScanVolumeBenchmark` の `timeline_*`
- 詳細の比較に使ったスクリプト: リポジトリに入れていない（分ける前のストアの API が違うため）

</details>

##### ホームの時間軸は名前付きの形で読む

ホームの時間軸は、録画一覧とは別の名前付きの形で読む。時間軸が描く項目だけを返し、ストアはドロップの集計だけを読む。

`GET /api/recordings/timeline` は `RecordingTimelineItem` の配列を返す。項目は id・site・種別・題名・開始時刻・長さ・状態・ドロップ集計である。

絞り込みは `status`（録画中・完了・失敗の 3 種で必須）、`from` / `to`、`limit` だけで、検証と既定値は一覧と同じ関数で決める。

項目の値は一覧の同名の項目と同じ変換で作り、`dropSummary` は一覧と同じく計測済みの行にだけ付く。一覧と単体取得の契約は変えない。

フィールド選択ではなく名前付きの形にした理由は、番組の「フィールド選択」と同じである。生成型が `Partial<T>` にならず、時間軸が一覧だけの項目を読めば型の検査で落ちる。

録画の名前付きの形はこれが 1 つ目で、組み合わせ爆発の兆候には当たらないので、GraphQL は再検討しない。

遅かった原因は、全取得グループを読む SQL と、項目の多い JSON の生成と送信である。問い合わせの言語を替えても、読む範囲を絞らなければ速くならない。

時間軸のクエリキーの先頭は `/api/recordings/timeline` になる。SSE の通知・再接続・60 秒の定期取得では、先頭の文字列の前方一致でキャッシュを無効化するので、時間軸も一覧と一緒に取り直す。

ごみ箱・復元・完全削除の直後の無効化は要素ごとの一致で行うので、時間軸のキーも明示して捨てる。予約画面の一覧と同じ扱いである。

<details><summary>根拠</summary>

- 測定の条件: 上の節と同じ seed と機械。同じ機械の HTTP サーバーへ gzip を受け付けて GET し、同じ絞り込みの一覧と時間軸を交互に 50 回ずつ測った
- HTTP の実時間（中央値）: 一覧 13.2〜15.2 ms に対し、時間軸は 3.1〜3.7 ms（3 本とも 0.24 倍）。最大は一覧 18.1 ms、時間軸 5.6 ms
- 3 本を順に読む合計（ホームを 1 回開く分）: 一覧の中央値 42.5 ms（最大 47.3 ms）に対し、時間軸は 10.2 ms（最大 12.2 ms）
- 応答の大きさ（200 件）: 伸長後は一覧 132〜186 kB、時間軸 32〜46 kB（0.24〜0.25 倍）
- gzip 後の大きさ: 一覧 7.5〜10.1 kB、時間軸 2.5〜2.7 kB（0.27〜0.33 倍）
- Go の時間（HTTP の実時間の中央値からストアの実時間の中央値を引いた値）: 一覧 2.4〜3.1 ms、時間軸 1.0〜1.4 ms。DB の時間は上の節の値と同じ
- 測定: `internal/api/recording_query_scan_bench_test.go` の `TestRecordingQuery_ScanVolumeBenchmark` の `timeline_*_http`
- 一覧の項目との一致と省略の契約: `internal/api/recordings_timeline_test.go`
- 時間軸のキーの無効化: `web/src/lib/events.ts` の `recordingTimelineQueryKeyPrefix`
- DB を再起動した直後: 時間軸は中央値で 1 本 7 ms 以内だった。再取得との差の 4〜7 割は、新しい接続の初回の準備だった（[冷えたキャッシュでのホームの録画取得](../data/recording-cold-cache.md)）

</details>

##### 録画中が少ないときも履歴の全体を読まない

録画中の一覧と時間軸の録画中は、録画中の行だけを持つ部分索引で読む。録画中は期間を絞らず日時の降順で上限まで返すので、録画中が上限に満たないと、日時の索引や表の全体を末尾まで読んでいた。

部分索引は `recordings_recording_program_start_at_id_idx` で、列と順序は日時の索引と同じ `(program_start_at DESC, id DESC)` である。述語は `status = 'recording' AND deleted_at IS NULL` で、通常一覧の基底述語に状態の一致を足しただけにした。置き換え済みは通常一覧に出るので、`superseded_at` は述語に入れない。

一覧はいつも毎回計画するので（上の「プリペアド文キャッシュと再計画」）、プランナは状態の値を見てこの述語に一致すると判断できる。汎用の計画に倒れて索引を使えなくなる心配は無い。

期間で絞って走査を抑える案は採らない。録画中を期間で絞ると、日をまたいで録画を続けている回が欠ける。

代わりに、状態を変える更新は HOT にならない。状態が部分索引の述語に入るので、録画中から完了への更新はどの索引にも行を足す。1 回の録画で 1 回しか起きないので、増える量は小さい。

<details><summary>根拠</summary>

- 測定の条件: 専用の DB に履歴 17,630 件と 73,000 件を入れ、録画中を 0・2・4 件にした（PostgreSQL 16.15、Linux x86-64）。読んだ行数とブロック数は `EXPLAIN (ANALYZE, BUFFERS)` の recordings の走査ノードの値で、DB の時間は計画と実行の和の 11 回の中央値
- 返す録画: 前日に始まって日をまたぐ回を含め、ごみ箱の録画中と録画中より新しい失敗を除いた ID と順序が、索引の有無で同じだった
- 索引が無いとき: どの件数でも Seq Scan で表の全体を読んだ
- 索引が無いときの履歴 17,630 件: 17,632〜17,644 行・392〜420 ブロック
- 索引が無いときの履歴 73,000 件: 73,002〜73,014 行を読んだ
- そのときのブロック数: 1,623〜1,647
- 索引があるとき: 時間軸は録画中の件数と同じ 0〜4 行・1〜2 ブロック、一覧は 1 件ごとの副問い合わせを含めて 0〜12 行・1〜30 ブロック
- 73,000 件の DB の時間: 時間軸は 9.3〜10.5 ms から 0.38〜0.42 ms、一覧は 14.6〜20.2 ms から 3.3〜4.1 ms になった。一覧に残る時間の大半は計画の時間である
- 索引の大きさ: 録画中 4 件で 16 kB。録画中が 3,000 件ある全件走査の測定用テストの seed でも、時間軸の録画中は 200 行で止まった
- 状態の更新: 73,000 件の表で、録画中から完了への 1 行ずつの更新 2,000 回を索引の有無で 3 回ずつ交互に測った。1 回の WAL は約 390 バイトから約 1,310 バイトに、時間は 0.12〜0.14 ms から 0.15〜0.17 ms に増えた
- 検査: `internal/api/recording_sparse_bench_test.go` の `TestRecordingQuery_SparseStatusScanBenchmark`。読んだ行数に全件走査の測定用テストと同じ上限を当て、同じ文を部分索引を落としたトランザクションで測って上限を超えることも毎回確かめる。環境変数は `ROKUBAN_BENCH_DATABASE_URL` で、渡した DB を TRUNCATE する
- 再現: 上の環境変数に移行済みの専用 DB を渡し、`go test ./internal/api/ -run TestRecordingQuery_SparseStatusScanBenchmark -v`
- 分布を変えた測定: 履歴 100 万件と失敗率 0〜1% でも読む行は変わらなかった（[状態別の録画検索の測定](../data/recording-status-benchmark.md)）
- MySQL: 状態別の索引を足さなくても、ルールを指定しない検索は返す行の数に近い行しか読まなかった（[MySQL の状態別の録画検索と索引](../data/mysql-recording-status-index.md)）

</details>

##### 失敗が少ないときも履歴の全体を読まない

失敗の一覧とホームの失敗警告は、生きている失敗の行だけを持つ部分索引で読む。失敗は普段少ないので、期間を絞らない一覧は表の全体を読んでいた。7 日前の下限を渡す警告も、密な履歴では窓の中を全部読んでいた。

部分索引は `recordings_failed_program_start_at_id_idx` で、列と順序は日時の索引と同じである。述語は `status = 'failed' AND deleted_at IS NULL AND superseded_at IS NULL` で、通常一覧の失敗の述語と同じにした。ごみ箱と状態を絞らない一覧は置き換え済みも出すので、この索引を使わない。

述語の列はどれも既に別の索引か索引の述語にあるので、HOT 更新は減らない。増えるのは、生きている失敗になる行の索引の 1 件だけである。

<details><summary>根拠</summary>

- 測定の条件: 専用の DB に履歴 73,000 件を 1 分おきと 30 分おきで入れた。機械と数え方は上の節と同じ
- 失敗の数: 0 件と、境界の 2 件だけと、10 件に 1 件の 3 通りに加え、10 件に 1 件のうち 9 割を置き換え済みにした
- 返す録画: ごみ箱と置き換え済みの失敗を除き、7 日前ちょうどを含めて 1 秒前を除いた ID と順序が、索引の有無で同じだった
- 失敗が 0〜2 件の一覧で索引が無いとき: Seq Scan で 73,002〜73,010 行を読んだ
- そのときのブロック数: 1,623〜1,636
- そのときの DB の時間: 索引が無いと 15.5〜22.3 ms で、索引があると 0〜8 行・1〜15 ブロックの 4.7〜6.3 ms になった
- 失敗が 0〜2 件の警告: 1 分おきの履歴では窓の中の 10,063〜10,067 行が 0〜4 行に、30 分おきでは 337〜341 行が 0〜4 行になった
- 置き換え済みが多い一覧: 4,805〜5,001 行が 150 行になった
- 失敗が 10 件に 1 件のとき: 一覧は 575〜591 行が 150 行、警告は 231 行が 60 行で、DB の時間はほぼ変わらなかった
- 索引の大きさ: 失敗が 0〜2 件で 8〜16 kB、生きている失敗が約 7,300 件で 240〜420 kB
- 更新: 200 件の書き換えを索引の有無で 5 回ずつ交互に測った。録画中から失敗では 1 行の WAL が約 1,400 バイトから約 1,480 バイトに増えた。置き換え済みにする書き換えと、録画中から完了への書き換えは変わらなかった
- 検査: `internal/api/recording_failed_bench_test.go` の `TestRecordingQuery_FailedScanBenchmark`。読んだ行数に上と同じ上限を当て、失敗が少ない母集団では索引を落とすと上限を超えることも確かめる。環境変数と再現の手順は上の節と同じ
- 移行と巻き戻し: `internal/db/migration_recordings_failed_idx_test.go`

</details>

##### キーワード正規化と検索エンジン

録画検索のキーワード正規化は EPG 検索と共有し、検索エンジンは共有しない。

検索エンジンを共有しない理由は、[data.md](../data.md) §5「録画検索は rulequery を共有しない」にある。

<details><summary>根拠</summary>

- EPG 検索と共有するキーワード正規化: `normalize_search_text`
- 共有しない検索エンジン: `internal/rulequery`

</details>

### 取り込み状態は一覧の要素に載せる（別エンドポイントにしない）

取り込みの状態は、録画の一覧の要素と単体取得に載せ、専用のエンドポイントは足さない。取り込み中かどうかは再生できるかと同じ質問で、一覧を引いた時点で答えが要るためである。

状態は `Recording.ingest` として載せる。別エンドポイントにすると、一覧の行数ぶん N+1 のリクエストになる。

#### 状態の導出

取り込みの進捗の権威は worker が DB に残した観測だけで、状態はその観測と資産・同期行の有無からリクエストのたびに導出する。列には焼かない。

api ロールは mirakc に問い合わせない（不変条件 1）ので、進捗の観測以外に頼れるものが無い。状態の値の意味と、なぜ「リトライ中」を持たないかは `openapi.yaml` の `IngestProgress` と [recording/ingest-followup.md](../recording/ingest-followup.md) §5.6 にある。

<details><summary>根拠</summary>

- worker が残す進捗の観測: `recording_ingest_progress`
- 状態の導出に使う資産と同期行: `media_assets`、`record_sync`
- 列に焼かず毎回導出する: 不変条件 9

</details>

#### 進捗の更新

取り込みの進捗は SSE で押さず、REST の再取得で収束させる。短い周期で取り直すのは、進捗の数字が動いている間だけにする。

```mermaid
flowchart TD
    A{"進捗の数字は動いているか"}
    A -->|動いている| B["5 秒の周期で再取得する"]
    A -->|動いていない| C["SSE グループの 60 秒 invalidate に任せる"]
    A -.->|却下: 未完了なら短い周期| D["pending が恒久的に残りうるので、ポーリングが止まらない"]
```

SSE はヒントで、状態の権威ではない。短い周期（5 秒）を張るのは進捗の数字が動いている間だけで、それ以外は SSE グループの 60 秒 invalidate に落とす（[frontend/recordings.md](../frontend/recordings.md)）。「未完了なら短い周期」にすると、`pending` が恒久的に残りうるためポーリングが止まらない。

<details><summary>根拠</summary>

- SSE はヒントで、状態の権威ではない: 不変条件 5
- pending が残りうる理由（行が消えない）: `record_sync`

</details>

### エンコードの試行状態も一覧の要素に載せる

未完了のエンコードの状態も、録画の一覧の要素と単体取得に載せる。専用のエンドポイントは足さず、リクエストのたびに導出する。

状態は `Recording.encodeStatus` として載せる。専用エンドポイントを増やすと、一覧の行ごとに N+1 の要求が必要になる。

#### 取り込み状態と共通の 3 点

エンコードの状態は、取り込み状態（上記）と同じく、別エンドポイントにせず、リクエストのたびに導出し、SSE では押さずに定期的な invalidate で収束させる。

「この録画のエンコードは進んでいるのか」は一覧を引いた時点で答えが要る質問で、分けると行数ぶんの N+1 になる。権威は worker が書いた試行の行で、api はそれと有効な encoded 資産から毎回組み立てる。専用トピックも NOTIFY も持たず、既存の `recordings` グループの 60 秒 invalidate で収束させる。

<details><summary>根拠</summary>

- worker が書く試行の行: `recording_encode_attempts`
- 組み立てに使う資産: `media_assets` の active な `encoded`
- エンコード状態を列に焼かず毎回導出する: 不変条件 9
- durable 状態は SSE で押さず、定期 invalidate で収束させる: 不変条件 5

</details>

#### 取り込み状態と違う点

取り込み状態と違う点は 2 つある。完了したプロファイルは出さず、待ち状態は、ジョブが来る根拠のある録画にしか付けない。ごみ箱の録画と、設定から消えたプロファイルには付けない。

```mermaid
flowchart TD
    P["プロファイル"] --> C{"完了しているか"}
    C -->|はい| N1["出さない"]
    C -->|いいえ| T{"ごみ箱の録画か"}
    T -->|はい| N2["試行状態ごと出さない"]
    T -->|いいえ| A{"試行の行があるか"}
    A -->|ある| S["その試行の状態を出す"]
    A -->|ない| R{"設定から消えたプロファイルか"}
    R -->|はい| N3["省く"]
    R -->|いいえ| Q["待ち状態を出す"]
```

完了したプロファイルは、`encodedAssets` の存在が「完了」を表すので、同じ情報を 2 つの配列で主張しないために出さない（`encodeStatus` は desired − observed の差だけ）。

`queued` は「来る根拠」があるものにしか付けない。api ロールは worker にも mirakc にも問い合わせない（不変条件 1）ので、「来る」と言えるかどうかは DB と自分の設定だけで決める必要がある。ごみ箱の録画は、reconciler が削除されていない行に絞るので、ジョブが二度と投入されない。`config.encode.profiles` から消えたプロファイルは、reconciler の対象プロファイル絞り込みが投入対象から外す。これは進捗の無いプログレスバーを出さないのと同じ判断である（[frontend/recordings.md](../frontend/recordings.md)）。**「設定を読む」判定を api に置いたのはここだけで、mirakc への問い合わせは足していない。**

状態の値の一覧と、`running` / `failed` の各値の意味と、失敗が固定される条件は `openapi.yaml` の `EncodeJobStatus` にある。表そのものの判断は [schema/recordings/satellites.md](../schema/recordings/satellites.md) の `recording_encode_attempts` 節である。

<details><summary>根拠</summary>

- ごみ箱の録画にジョブが投入されない: reconciler の絞り込み `deleted_at IS NULL`
- 設定から消えたプロファイルを外す: reconciler の `known_profiles` 絞り込み

</details>

#### 契約に載せない情報

失敗理由と最後の試行時刻は、契約に載せない。読み手は運用者の SELECT である。

運用者の読み方は [runbook/troubleshooting.md](../runbook/troubleshooting.md) にある。

<details><summary>根拠</summary>

- 契約に載せない項目: `error`、`attempted_at`

</details>

### 録画単体: `GET /api/recordings/{id}`

録画単体の取得は、一覧要素と同形の 1 件を返す。ごみ箱の録画も 200 で返し、完全削除済みの録画だけは 404 にする。

```mermaid
flowchart TD
    R["録画単体の取得"] --> S{"録画の状態"}
    S -->|通常| A["200"]
    S -->|ごみ箱| B["200（メディア配信は 404）"]
    S -->|完全削除済み| C["404"]
```

この 1 件は、skip 理由や予約からのリンクの遷移先になる。ごみ箱の録画を 200 で返すのは、一覧の `trash=true` が既にメタデータを 200 で返しているためである。単体取得だけ厳しくする理由が無い（メディア配信がごみ箱を 404 にする契約 [api/media.md](media.md) とは別の判断）。完全削除済みの行は、ファイルが既に無く通常一覧・ごみ箱一覧のどちらにも現れないので、単体取得だけ見える形にしない。

<details><summary>根拠</summary>

- ごみ箱の行: `deleted_at IS NOT NULL`
- 完全削除済みの tombstone: `purged_at` が立った行

</details>

#### 再開位置と視聴済み印

再開位置と視聴済み印は、同じ録画の行を宛先にして書く。視聴済み印は選択した行へ書き、読むときは同じ放送イベントの行を束ねるので、未視聴へ戻すと同じイベントの印がすべて消える。

再開位置は `/api/recordings/{id}/playback-position` の `PUT` / `DELETE` で扱い、再生中の資産によらず原本時間軸の ms で保存する。`GET /api/recordings/continue-watching` は位置の更新時刻が新しい順に返す。世帯共有の視聴済み印は `/api/recordings/{id}/watched` の `PUT` / `DELETE` で扱う。

<details><summary>根拠</summary>

- 視聴済み印を束ねる放送イベントの組: `(network_id, service_id, program_start_at)`

</details>

### シリーズの棚と分類ルール: `GET /api/recording-shelves` / `/api/label-rules`

シリーズの棚は、録画を実効シリーズごとに集計した射影である。録画の行の同一性もキーセットの軸も変えず、録画一覧にシリーズの絞り込み軸も足していない。

`Recording.series` は実効シリーズ（分類ルールが当たればその値、当たらなければ自動キー）で、棚の `value` と同じ空間の値である。`/api/recordings` に `series` の絞り込み軸は足していない。

#### 棚の集計

棚は、削除されておらず置き換えられてもいない録画全体を母集団にして集計する。録画中・取り込み待ち・失敗も含む。

`count` はこの母集団の件数で、`playableCount` は原本または有効な encoded 資産がある録画の件数になる。`latestStartAt` は棚内で最も新しい番組開始時刻で、`representativeId` はその録画の id を指す。`title` は代表録画の生タイトルで、`value` を正規化前の表示名として置き換えるものではない。

<details><summary>根拠</summary>

- 母集団の条件: `deleted_at IS NULL AND superseded_at IS NULL`

</details>

#### 棚の画面

シリーズ画面は、番組ハブを開ける棚だけを出す。API は状態を失わないよう、開けない棚も返す。

`/series` は `value` をシリーズ名、`title` を補助表示に使い、`playableCount` と `latestStartAt` を付ける。`value` が `NULL` の棚が、番組ハブを開けない棚である。棚全体を選ぶリンクは `/recordings/{representativeId}/series` に向く。

#### 棚のパス

棚のパスを、録画単体のパスの id の位置と重なる形にしない。id と区別できなくなるためである。

`/api/recordings/shelves` にすると、`/api/recordings/{id}` の id が `shelves` の場合と曖昧になる。

#### 分類ルール

分類ルールの作成・更新・削除は、commit した後に全件再評価のジョブを投入する。投入に失敗しても、15 分ごとの定期の再評価が拾う。

CRUD は `/api/rules`（録画ルール）に倣う形である。トリガーは自分の行しか見ないので、再評価のジョブが無いと既存の録画は追従しない。値が正規化で空になるルールは 400 で拒否する。何も主張しないルールを作らせない。

`LabelRule.valueKey` は実効の棚キー（`value` に自動キーと同じ正規化を通した結果）で、`value` と食い違いうる（最初の空白で切れる）。一覧はこれを見せ、フォームは入力中の値を `GET /api/label-rule-value-key` に問い合わせて見せる。正規化は SQL 関数の 1 箇所に置き、クライアントへ複製しない。

分類ルールの画面は `/rules` に置く。シリーズ画面からルールを作る入口も同じ画面のフォームを開き、作成・更新・削除後は再評価ジョブの完了に合わせて棚を更新する。API は件数によらず全部の棚を返す。判断の根拠は [data/series.md](../data/series.md) §8。

<details><summary>根拠</summary>

- 分類ルールの表: `label_rules`

</details>
