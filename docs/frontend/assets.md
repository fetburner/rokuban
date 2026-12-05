> [frontend.md](../frontend.md) の一部。索引から辿る

# アセット配信 --- go:embed / S3+CDN 両対応

同じビルド成果物の公開ファイルを、バイナリへの同梱と S3 バケットへの同期の両方に使う。フロントのコードとビルドは両モードで同一である。

<details><summary>根拠</summary>

- 同じ成果物: `dist/`

</details>

## 両立のための規約

両モードで同じ挙動にするために、SPA フォールバック・API パス・SSE の振り分け・キャッシュ・後方互換の 5 点を揃える。各規約の要点は次の表の通り。

| 規約 | 要点 |
|---|---|
| SPA フォールバック | 両モードで用意 |
| API パス | 常に相対パス `/api/*` |
| SSE の振り分け | notifier（常駐）へ |
| キャッシュ規約 | 内容ハッシュ付きだけ immutable |
| 後方互換 | 運用開始後は API を保つ |

### SPA フォールバックと API パス

SPA フォールバックは両モードで用意し、API は常に相対パスで叩く。S3 配信時は CDN のパスルーティングで API をバックエンド origin へ振り分けるので、CORS も実行時のコンフィグ注入も要らない。

SPA フォールバックは Go 側が catch-all、S3 側が CloudFront Function の rewrite などで用意する。API のパスは `/api/*` で、S3 配信時にその全体をバックエンド origin へ振り分ける。

### SSE の振り分け

SSE だけは、api（scale-to-zero）には向けず、常駐する notifier へルーティングする。CDN のパスルーティングで SSE のパスを先に notifier origin へ、残りの API を api origin へ振り分ける。

API のパスの中で例外になるのは `/api/events` だけで、`/api/*` より先に、最長一致的に振り分ける。タイムアウトとキャッシュ無効化の設定も要る。CDN を迂回して notifier に直接繋ぐ選択肢も残す。

### キャッシュ規約

内容ハッシュ付きのアセットだけに immutable を付け、**それ以外はすべて no-cache にする。** go:embed モードでも同じヘッダを付けて挙動を揃える。

付けるヘッダは `Cache-Control` である。

### 後方互換

UI と API のデプロイのタイミングはずれうるので、運用開始後は API の後方互換を保つ。運用開始前は保たない（[api/rest.md](../api/rest.md) §契約の保護）。破壊的変更は、OpenAPI 生成クライアントの差分として CI で検知する。

<details><summary>根拠</summary>

- Vite のハッシュ付きアセット名: `assets/<name>-<content-hash>.<ext>`
- immutable を付けるヘッダ: `Cache-Control: immutable`
- 先に notifier へ振り分ける SSE のパス: `/api/events`
- ハッシュ付き名の判定と Cache-Control: `TestSPA_CacheControlByAssetName`

</details>

## ハッシュを持たないファイルに no-cache を付け忘れない

ハッシュ付きアセット以外は、一律 no-cache にする。内容ハッシュを持たないのは、エントリの HTML と、静的ファイル置き場由来のファビコン類である。内容が変わってもパスが変わらないので、キャッシュ指定を落とすと差し替えが伝わらない。

埋め込んだ FS の更新時刻はゼロ値なので、標準の配信関数は `Last-Modified` も `ETag` も出せない。`Cache-Control` がなければ検証子もなく、ブラウザのヒューリスティックキャッシュに委ねることになる。「ファビコンを差し替えたのに古いものが出続ける」という形で現れる。

<details><summary>根拠</summary>

- ハッシュを持たないファイル: `index.html`、`public/` 由来の `favicon.svg` / `favicon.ico` / `apple-touch-icon.png`
- 更新時刻がゼロ値で検証子が出せない: 埋め込み FS の `ModTime`、`http.ServeContent`
- ハッシュ付きアセットの置き場: `assets/*`

</details>

## 配信経路の整理

単一バイナリの Go 直接配信は、キャッシュヘッダーで再訪の転送を省く。SPA の初回取得には事前圧縮を使い、API の JSON 応答はリクエストごとに gzip にする。Go の直接配信の前に nginx のキャッシュを挟むと配信経路が 3 つになるため、挟まない（参照: [api.md](../api.md) のメディア配信）。

S3+CDN では、CDN のエッジで圧縮した配信を想定している。CDN の圧縮設定と、`Accept-Encoding` をキャッシュキーに含める設定は、どちらもリポジトリ外にあり、未検証である。

### 圧縮

Go の直接配信では、一部の静的ファイルをビルド時に圧縮する。事前圧縮を使わない場合は従来の配信を保つ。

ハッシュ付きの JS と CSS のうち、gzip より小さくなるものを Brotli にする。事前圧縮版は `dist/.brotli/` に置き、埋め込みにだけ使う。S3 への同期では `.brotli/*` を除外する。

事前圧縮版は元と同じ URL で返す。クライアントが `br` を明示して優先する完全な GET に限る。同じ URL の圧縮形式は `Vary: Accept-Encoding` で区別する。圧縮版の専用 URL は公開しない。

`br` が使われない場合や事前圧縮版がない場合は、従来の gzip または identity に戻る。HTML と API の JSON は対象外である。小さい応答は圧縮しない。

HEAD と Range があるリクエストも従来の経路を使う。Content-Range のある応答は圧縮しない。複数範囲の 206 は対象の型に入らない。SSE と動画・画像の範囲配信は圧縮しない。

<details><summary>根拠</summary>

- 最小サイズ未満は圧縮しない: `TestJSONMinimumSizeBoundary`（1023 B は identity、1024 B は gzip）
- `Accept-Encoding` が無いとき・gzip を受け付けないとき（`gzip;q=0` など）は圧縮しない: `TestAbsentAcceptEncodingGetsIdentity` / `TestJSONGzipNegotiation`
- HTTPS のブラウザ（`br, zstd` も送る）にも gzip を返す: `TestJSONGzipNegotiation`（`browser over HTTPS`）
- 対象の型ごとの gzip・identity: `TestStaticCompressionByContentType`（SPA の配信物）
- 複数範囲の 206 は対象の型に入らず identity: `TestSPAGzip`（`multi-range 206 stays identity`）
- SPA の gzip と Range 応答（identity の 206）: `TestSPAGzip`
- 事前圧縮版の生成と復元: `web/scripts/brotli-assets.ts`、`web/tests/brotli-assets.test.ts`
- Brotli の交渉と条件付き配信: `TestSPABrotliNegotiation`、`TestSPABrotliLegacyAndConditionalResponses`
- 圧縮済みファイルの非公開: `TestSPABrotliUsesOnlyPrivateHashedSidecars`
- SSE・メディアの範囲配信は圧縮しない: `TestCompressionLeavesSSEAndMediaRangeAlone`（生成 API のルートの外にある JSON も identity）
- 圧縮の内側で panic したとき、書き出し前は JSON の 500、書き出し後は接続を切る: `TestCompressionPanicHandling`
- 圧縮の実装: `github.com/klauspost/compress/gzhttp`（`Accept-Encoding` の交渉・`Vary`・Content-Range のある応答の除外はライブラリが行う）
- localhost 以外の HTTP で送る `Accept-Encoding` は `gzip, deflate`: Chrome 158・Chromium 159・Firefox 159 の実測（再現用のテストはない）
- HTTPS と localhost で送る `Accept-Encoding` は `br, zstd` も含む: 同じ実測

</details>
