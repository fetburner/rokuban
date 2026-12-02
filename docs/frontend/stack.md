> [frontend.md](../frontend.md) の一部。索引から辿る

# 前提条件と採用スタック

フロントは、静的ファイル一式の成果物にできる構成だけを採る。その上で Vite + React + TypeScript を中心に、技術選定の決め手と書体の判断を残す。

## 前提条件

成果物は静的ファイル一式でなければならない。go:embed で単一バイナリに同梱するためである。SSR サーバーを要求するフレームワーク（Next.js 標準構成、Nuxt SSR、Remix）は自動的に除外される。自宅内か認証の内側で動く管理 UI なので、SSR の動機（SEO・初回表示）も元々ない。

## 採用スタック

採用は Vite + React + TypeScript を中心に、TanStack・orval・Tailwind + shadcn/ui を重ねた構成である。動画再生はネイティブの video 要素と hls.js を使い分け、フォントは英数字と和文の 2 書体を自前配布する。個別の採用技術は次の表の通り。

| カテゴリ | 採用技術 |
|---|---|
| ビルド + フレームワーク | Vite + React + TypeScript |
| 状態管理・ルーティング・仮想化 | TanStack Query / Router / Virtual |
| API クライアント生成 | orval |
| スタイリング + UI コンポーネント | Tailwind + shadcn/ui |
| 動画再生 | `<video>` + hls.js |
| フォント | Geist Variable + Noto Sans JP Variable |

動画再生は、VOD（MP4 progressive）にネイティブの `<video>` を使い、ライブに hls.js を使う。hls.js はライブ視聴画面でだけ動的 import し、バンドルは別チャンクに分ける。フォントはどちらも `@fontsource-variable/*` で自前配布する。orval は OpenAPI から型付きクライアントと TanStack Query のフックを生成する。

## TypeScript の型検査

コンパイル時の型検査は実行時入力の検証と併用する。

アプリと Node の両方で `strict`・`noImplicitReturns`・`noUncheckedIndexedAccess` を明示する。`noImplicitReturns` は計測時点で違反が無く、修正なしで将来の戻り値漏れを検出できる。`noUncheckedIndexedAccess` は配列・添字の境界で要素の存在確認を求める。

両フラグが効いていることは、`web/src/test/compiler-flags.ts`（アプリ）と `web/tests/compiler-flags.ts`（Node）が検査する。どちらもフラグが無ければ通ってしまう書き方に `@ts-expect-error` を付けてあり、フラグを外すと TS2578（未使用の `@ts-expect-error`）で型検査が落ちる。各ファイルの export は他から参照されないが、消すとこの検査も無くなる。

`exactOptionalPropertyTypes` は見送る。TypeScript 6.0.3 で有効にして測ると、手書きコードで 134 件、テストで 26 件の診断が出た。一方、上書き PATCH が省略と `undefined` を取り違えている箇所は見つからず、既存コード全体を直す根拠がなかった。PATCH で省略したフィールドの意味は [reservation-model.md](../recording/reservation-model.md) §overrides API の形が決める。

## 技術選定の決め手

決め手は 4 つある。SSE と相性が良くバックエンドの設計と対称になること、OpenAPI ファーストと繋がること、番組表グリッドのエコシステムが厚いこと、フォントを 2 書体に分けることである。

### 1. SSE との組み合わせがバックエンドの思想と対称になる

バックエンドは「NOTIFY はヒント、正しい状態はテーブルの再読で得る」のレベルトリガー設計であり（参照: [data.md](../data.md)）、フロントも同じ形にできる。SSE イベントは該当クエリの再取得の合図に徹し、正しい状態は常に REST から取り直す。取りこぼしはグループごとの定期的な再取得で回復する。プッシュされたデータを信頼して手元の状態を書き換える設計より、失敗の仕方が大幅に単純になる。

定期的な再取得は、グループの周期と対象を [api.md](../api.md) §SSE の表に任せる。ここに列挙すると、グループが増えたときに列挙だけが古くなるためである。`staleTime` は判定の期限であり、再取得の周期タイマーではない。そのため、この定期経路が対称性でいう「定期 reconcile」に当たる。

<details><summary>根拠</summary>

- 該当クエリの再取得: `invalidateQueries`
- 定期的な再取得の実装: `lib/events.ts`
- 期限であって周期ではない: `staleTime`

</details>

### 2. OpenAPI ファーストとの接続

orval で型付きフックまで生成物にできる。例えば録画一覧の取得フックである。CI に組み込み、契約の破壊的変更は生成物の差分として検知する（参照: [api.md](../api.md) の REST API）。

<details><summary>根拠</summary>

- 生成されるフックの例: `useListRecordings()`

</details>

### 3. 番組表グリッドのエコシステム

番組表グリッドはこのアプリ最大の UI 課題で、数十チャンネル x 24 時間の巨大な仮想スクロール面になる。TanStack Virtual でも canvas でも、この規模の実装例とライブラリの厚みは React が頭一つ抜けている。Vue 3 や Svelte 5 でも成立する領域なので、決定打はエコシステムの厚みである。

### 4. フォントは英数字と和文で 2 書体を使い分ける（Geist は廃止しない）

英数字は Geist、和文は Noto Sans JP の 2 書体を使い、Geist は廃止しない。Geist は日本語グリフを持たないので、単独指定のままでは和文が指定していないシステムフォールバックで描画される。数字の等幅は Geist が担う。この形は実ブラウザの実測で裏付けてある。

#### 書体の足し方

Geist を廃止せず、サンセリフ指定の先頭に残したまま Noto Sans JP を足す。フォールバックは文字単位で解決されるので、指定を 1 回変えるだけで英数字と和文の両方に適用される。

この UI は本文のほぼ全部が和文だが、Geist は日本語グリフを持たない。ファビコンは既に Noto Sans JP Black で、書体は既に意匠の一部になっている（[branding.md](branding.md)）。

並びの権威は CSS のサンセリフ指定にある。フォールバックの解決は文字単位で、要素単位ではない。1 つのテキストノードの中でも、グリフを持つ最初のフォントが文字ごとに選ばれる。そのため、英数字と和文の使い分けをコンポーネント側の条件分岐で書く必要は無く、指定を 1 回変えるだけで両方に適用される。和文のシステムフォント（ヒラギノ / 游ゴシック / メイリオ）は、Noto Sans JP のダウンロード中とダウンロード失敗時の保険である。

<details><summary>根拠</summary>

- 日本語の画面であること: `<html lang="ja">`
- 並びの権威: `web/src/index.css` の `--font-sans`
- ダウンロード中の表示: `font-display: swap`

</details>

#### 数字の等幅は Geist が担う

Geist を残す理由は数字である。Geist Variable は tabular-nums で実際に等幅になるが、Noto Sans JP Variable の半角数字は既定でほぼ等幅で、指定の有無で幅が変わらない。

tabular-nums（[design.md](design.md)「数字は tabular-nums」）が実際に等幅を作るかを、実ブラウザで実測した。Geist Variable は無指定だと数字の 1 は 8 よりずっと狭い比例幅になる。Noto Sans JP Variable は適用されてもされなくても実害はない。

したがって、時刻・尺・PID などの数字は Geist が担当する形が実測で裏付けられていて、Geist を廃止する積極的な理由もない。tabular-nums は `html` に 1 度だけ当て、個別指定はしない。これは [design.md](design.md)「数字は tabular-nums」の判断である。

<details><summary>根拠</summary>

- 比べた数字: `1` と `8`
- 等幅を作る指定: `font-variant-numeric: tabular-nums`（略称 `tabular-nums`）
- 解決が文字単位の指定: `font-family`
- Geist が持つ OpenType 機能: `tnum`

</details>

#### サイズへの影響（実測）

和文フォントの配信は現行の形（メイン CSS に同居、表示は swap）のまま変えない。測った案は、転送量を十分に減らすか、CLS と FCP を改善するかのどちらかを満たさなかった。

測定の条件は次の通り。本番ビルドを `vite preview` で配り、転送量は gzip の量で数えた。Go 配信も gzip に固定して圧縮される（`internal/api/compression.go` の gzhttp。zstd は無効）。キャッシュなしで読み込んだ。モバイルは 390×844、1.6Mbps・RTT 150ms・CPU 4 倍。デスクトップは 1350×940、10Mbps・RTT 40ms・CPU 1 倍。データは `web/e2e/design-fixtures.mjs` の応答。計測スクリプトはリポジトリに入れていない。

現行の値:

| 項目 | 値 |
|---|---|
| メイン CSS（描画を止める）の転送 | 52,366 B（生 205,302 B） |
| うち Noto の @font-face の分 | 約 31,600 B（gzip。別ファイルに分けた試行での値） |
| 1 画面の転送フォント（`/` モバイル） | 394,744 B（17 個） |
| 1 画面の転送フォント（`/recordings` モバイル） | 497,472 B（22 個） |
| Noto の字種別チャンク（124 個）の合計 | 5,473,652 B（約 5.2 MiB。画面に出る字種の分だけ取得される） |
| 単一バイナリの増分（Noto あり / なし） | 75,625,954 B / 69,978,802 B（+5,647,152 B、約 5.4 MiB） |
| dist 全体の見かけの大きさ | 8,206,672 B（138 ファイル） |

Noto の字種チャンクは `go:embed` で単一バイナリに入るので、その分だけバイナリが大きくなる。外部 CDN を増やさず単一バイナリで配る要件を優先した結果である。

| 条件 | FCP (ms) | LCP (ms) | CLS |
|---|---|---|---|
| `/` モバイル | 2,784 | 2,832 | 0.0009 |
| `/recordings` モバイル | 2,808 | 2,880 | 0.0909 |
| `/` デスクトップ | 516 | 532 | 0.0008 |
| `/recordings` デスクトップ | 528 | 556 | 0.0315 |

比べた案（`/recordings` モバイルの CLS は各 5 回の中央値。遅延は Noto の woff2 を 3 秒遅らせた場合）:

| 案 | 結果 | 判定 |
|---|---|---|
| Noto の CSS を `media="print"` で先読みし、読めたら全メディアに切り替える | メイン CSS の転送は 18,978 B まで下がったが、FCP・LCP はほぼ変わらない。遅延時のシフトが一部の回で 0.2 を超えた | 採らない |
| Noto の CSS を JS で後から挿入する | 遅延なしの CLS が 0.1212 に上がり、遅延時は 0.1603。FCP は約 190 ms 速い | 採らない（CLS が悪化） |
| Noto の CSS を動的 import で読む | `/` モバイルの FCP は 2,624 ms。`/recordings` モバイルの CLS は 0.104 | 採らない（CLS が悪化） |
| Geist を preload する | 遅延なしの CLS は 0.0670 だが、全フォント遅延時は 0.1433。FCP は約 130 ms 遅い | 採らない（遅延時に不安定） |
| Noto の字種チャンク 21 個を preload する | FCP が 5,516 ms | 採らない |
| Noto の面だけ `font-display: optional` にする | 1 回の計測で CLS が 0.171 | 採らない |
| wght を 400〜600 に絞った可変フォント | 転送は約 9% 減（`/` 358,308 B、`/recordings` 451,460 B、`/search` 279,188 B）。CLS と FCP は変わらない。ビルドに fontTools が要る | 採らない（新規依存の利得が小さい） |
| 400・500・600 の静的インスタンス | `/` は +9%、`/recordings` は −21%、`/search` はほぼ同じ。メイン CSS に 372 面増え、モバイル FCP は約 290 ms 遅い | 採らない |

採用は現行の構成（メイン CSS に同居、`font-display: swap`）のまま。Geist と Noto Sans JP の 2 書体、文字単位のフォールバック、`tabular-nums` は変えていない。字の範囲に絞ったサブセットは、任意の番組名が欠けるので採らない。

未解決:

- 1 画面の転送フォントの大半は字種チャンクである。書体の軸を絞っても減るのは約 9% にとどまる。
- データのある `/recordings` でフォントが遅れて差し替わると、CLS が増える。遅延なしのモバイル中央値は 0.0675、Noto を遅らせると 0.1042 になり、差は約 0.037 ある。`web/e2e/font-delivery.mjs` の ③ はこの増分の上限 0.02 を超えるため、現行の構成では NG になる。大きいシフトはフォント遅延がなくても出るデータ由来のもので、Noto の差し替えが加える分は約 0.014 である。
- フォールバックの計量を合わせる方法（`local()` の面に size-adjust と ascent-override を付ける）は未測定。差し替えの増分を抑えられるかはまだ分からない。

<details><summary>根拠</summary>

- 転送量の出典: `vite preview` が返す gzip 転送量。Go 配信も gzip に固定されている（`internal/api/compression.go`）。
- 字の範囲の分割: `@fontsource-variable/noto-sans-jp` の `unicode-range`
- 判定の実装: `web/e2e/font-delivery.mjs`（①2 書体と tabular-nums、②任意字種の欠字、③フォントファイルの中断・遅延による CLS の増分）

</details>
