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

和文フォントの配信は現行の形（メイン CSS に同居）のまま変えない。描画を止めない配信の 3 案は、いずれも CLS を悪化させるか FCP の改善を示せなかったため採らなかった。判定は別の e2e が実ブラウザで行う。

測定の条件は次の通り。本番ビルドを `vite preview` で配り（gzip で転送）、キャッシュなしで読み込んだ。モバイルは 390×844、1.6Mbps・RTT 150ms・CPU 4 倍。デスクトップは 1350×940、10Mbps・RTT 40ms・CPU 1 倍。画面は `/` と `/recordings` で、データは `web/e2e/design-fixtures.mjs` の応答。各条件 5 回の中央値を載せる。計測スクリプトはリポジトリに入れていない。

現行の値:

| 項目 | 値 |
|---|---|
| メイン CSS（描画を止める）の転送 | 52,366 B（生 205,302 B） |
| うち Noto の @font-face の分 | 約 31,600 B（gzip。別ファイルに分けた試行での値） |
| 1 画面の転送フォント（`/` モバイル） | 394,744 B（17 個） |
| 1 画面の転送フォント（`/recordings` モバイル） | 497,472 B（22 個） |

| 条件 | FCP (ms) | LCP (ms) | CLS |
|---|---|---|---|
| `/` モバイル | 2,784 | 2,832 | 0.0009 |
| `/recordings` モバイル | 2,808 | 2,880 | 0.0909 |
| `/` デスクトップ | 516 | 532 | 0.0008 |
| `/recordings` デスクトップ | 528 | 556 | 0.0315 |

比べた案:

| 案 | 結果 | 判定 |
|---|---|---|
| Noto の CSS を非同期に読む（`media="print"` で先読みし、読めたら全メディアに切り替える） | メイン CSS の転送は 18,978 B まで下がったが、FCP・LCP はほぼ変わらない（`/` モバイル FCP 2,788）。デスクトップ `/recordings` で CLS が 0.126 の回が 5 回中 1 回あり、別の再実行でも 0.11 のシフトが 6 回中 3 回出た。遅れて届いた Noto に差し替わるときの折り返しの変化と見ている | 採らない |
| Noto の CSS を動的 import で読む | `/` モバイルの FCP が 2,624、LCP が 2,668 になった。一方 `/recordings` モバイルの CLS は 0.104 になり、5 回とも同じ値だった | 採らない（CLS が悪化） |
| Noto の面だけ `font-display: optional` にする | 1 回の計測で `/recordings` モバイルの CLS が 0.171 になった | 採らない |

採用は現行の構成（メイン CSS に同居、`font-display: swap`）のまま。Geist と Noto Sans JP の 2 書体、文字単位のフォールバック、`tabular-nums` は変えていない。字の範囲に絞ったサブセットは、任意の番組名が欠けるので採らない。

未改善分:

- 1 画面の転送フォントの量は変わらなかった。字の範囲ごとに分かれた 124 個のチャンクは、もともと必要な分だけ取得される。量を減らすには、wght 軸を固定した静的インスタンスを作るか、サブセットにする必要がある。前者は未測定で、後者は採らない。
- データのある画面でフォントが遅れて差し替わると、CLS が増える。`/recordings` モバイルで Noto の woff2 を 3 秒遅らせると 0.104 になり、遅らせないと 0.068 だった。診断では、差し替えの時点で 0.034 のシフトを 1 回確認した。未解決: 差し替えによるシフトを抑える方法（フォールバックの計量の合わせ込みなど）は、まだ試していない。
- `font-delivery.mjs` の CLS 判定は、一覧が空の `/search` で測っている。データのある画面の差し替えによるシフトは、この判定に含まれていない。

<details><summary>根拠</summary>

- 転送量の出典: `vite preview` が返す gzip 転送量。Go 配信の圧縮方式は、この測定では確認していない
- 字の範囲の分割: `@fontsource-variable/noto-sans-jp` の `unicode-range`
- 判定の実装: `web/e2e/font-delivery.mjs`（①2 書体と tabular-nums、②任意字種の欠字、③フォントファイルの中断・遅延）

</details>
