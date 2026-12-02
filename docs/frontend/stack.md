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

和文フォントの配信は現行の構成（メイン CSS に同居、表示は swap）のまま変えない。Geist と Noto Sans JP の 2 書体、文字単位のフォールバック、tabular-nums も変えない。測った代替案は、どれも得られる改善より代償（CLS の増加、FCP の遅れ、新しいビルド依存、欠字）の方が大きかった。

測定は 2026-12-03、main の f81aa0de の上に作ったビルドで行った。転送量は `vite preview` の gzip 量で、キャッシュなしで読み込んだ。モバイルは 390×844、1.6Mbps・RTT 150ms・CPU 4 倍。デスクトップは 1350×940、10Mbps・RTT 40ms・CPU 1 倍。データは `web/e2e/design-fixtures.mjs` の応答。計測スクリプトはリポジトリに入れていない。

| 項目 | 値 |
|---|---|
| メイン CSS（描画を止める）の転送 | 52,366 B（生 205,302 B） |
| うち Noto の @font-face の分 | 約 31,600 B（gzip） |
| 1 画面の転送フォント（`/` モバイル） | 394,744 B（17 個） |
| 1 画面の転送フォント（`/recordings` モバイル） | 497,472 B（22 個） |
| Noto の字種別チャンク（124 個）の合計 | 5,473,652 B（約 5.2 MiB。取得されるのは画面の字種の分だけ） |
| 単一バイナリの増分（Noto あり / なし） | 75,625,954 B / 69,978,802 B（+5,647,152 B、約 5.4 MiB） |
| dist 全体の見かけの大きさ | 8,206,672 B（138 ファイル） |

Noto の字種チャンクは `go:embed` で単一バイナリに入るので、その分だけバイナリが大きくなる。外部 CDN を増やさず単一バイナリで配る要件を優先した結果である。

今でも浮かぶ案と、測って分かった失敗は次のとおり。以下の CLS は、スロットル有りのモバイル `/recordings`（各 5 回の中央値）の値である。

- Noto の CSS を `media="print"` で先読みする。FCP は縮まず、データのある画面で遅延時の CLS が増える（一部の回で 0.2 を超えた）。
- Noto の CSS を JS で挿入する、または動的 import で読む。FCP は約 160〜190 ms 縮むが、データのある画面で CLS が増える。JS 挿入では遅延なしでも CLS が 0.0909 から 0.1212 に上がり、動的 import では `/recordings` モバイルの CLS が 0.104 になった。
- 書体の wght を 400〜600 に絞る。転送は約 9% 減る（`/` 358,308 B、`/recordings` 451,460 B）が、ビルドに fontTools が要る。
- 400・500・600 の静的インスタンス。転送量は画面で逆に振れる（`/` は +9%、`/recordings` は −21%、`/search` はほぼ同じ）。メイン CSS の @font-face が 372 個増え、モバイルの FCP が約 290 ms 遅れる。
- 字の範囲に絞ったサブセット。任意の番組名の字が欠ける。
- Geist の preload。遅延なしでは CLS が 0.0909 から 0.0670 に下がるが、全フォントが遅れる条件では 0.1433 に上がる。遅延なしの利得は、遅延時の悪化と引き換えになる。

未解決: データのある `/recordings`（モバイル、スロットル無し）で全 woff2 を 3 秒遅らせると、CLS の中央値が 0.0675 から 0.1042 に上がる。フォールバックの計量を合わせて抑えられるかは未測定。

<details><summary>根拠</summary>

- 転送量の出典: `vite preview` が返す gzip 転送量。Go 配信も gzip に固定されている（`internal/api/compression.go`）。
- 字の範囲の分割: `@fontsource-variable/noto-sans-jp` の `unicode-range`
- 判定の実装: `web/e2e/font-delivery.mjs`（① 任意字種の欠字、② `font-display`）。2 書体と tabular-nums は `web/e2e/checks/design.md` の `design-appearance.mjs`。

</details>
