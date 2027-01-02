> [frontend.md](../frontend.md) の一部。索引から辿る

# 前提条件と採用スタック

フロントは、静的ファイル一式の成果物にできる構成だけを採る。その上で Vite + React + TypeScript を中心に、技術選定の決め手と、書体と放送 TS のインターレース解除の判断を残す。

## 前提条件

成果物は静的ファイル一式でなければならない。go:embed で単一バイナリに同梱するためである。SSR サーバーを要求するフレームワーク（Next.js 標準構成、Nuxt SSR、Remix）は自動的に除外される。自宅内か認証の内側で動く管理 UI なので、SSR の動機（SEO・初回表示）も元々ない。

## 採用スタック

採用は Vite + React + TypeScript を中心に、TanStack・orval・Tailwind + shadcn/ui を重ねた構成である。動画再生はネイティブの video 要素と、放送 TS を変換して再生する player を使い分け、フォントは英数字と和文の 2 書体を自前配布する。個別の採用技術は次の表の通り。

| カテゴリ | 採用技術 |
|---|---|
| ビルド + フレームワーク | Vite + React + TypeScript |
| 状態管理・ルーティング・仮想化 | TanStack Query / Router / Virtual |
| API クライアント生成 | orval |
| スタイリング + UI コンポーネント | Tailwind + shadcn/ui |
| 動画再生 | `<video>` + 同梱の放送 TS の player |
| フォント | Geist Variable + Noto Sans JP Variable |

動画再生は、VOD（MP4 progressive）にネイティブの `<video>` を使い、ライブと原本の放送 TS に同梱の player を使う。フォントはどちらも `@fontsource-variable/*` で自前配布する。orval は OpenAPI から型付きクライアントと TanStack Query のフックを生成する。

ルートは URL と検索値の検証を先に行い、画面の実装は遷移時に読み込む。依存ライブラリを分割するだけでは画面コードが初期バンドルに残るため、未訪問画面のコードも初回に配信される。

画面の実装は、遷移先へのリンクに hover・フォーカス・タッチした時点で取得し始める。クリックしてから取得すると、初回の遷移はチャンクの取得を待つ。ホームの描画後に全画面を先に取得する案は採らない。初期読み込みから外したコードを、開かない画面の分まで取得することになるためである。

URL を直接開いたときは、開いた画面の実装を入口の JS と並べて取得し始める。画面の実装は動的 import なので、そのままでは入口の JS を取得して評価し終えるまで要求が始まらない。ビルド時にルートの path と画面の実装の組を読み、画面のチャンクとその静的な import の一覧を HTML に埋める。HTML の小さなスクリプトが、開いた URL に当たる画面の分だけを modulepreload する。開かない画面の分は取得しない。

デプロイ前から開いているタブが、消えたチャンクを要求して読み込みに失敗したときは、ルーターが 1 回だけ自動で再読み込みする。import のエラーを別のエラーに包み直すと、この再読み込みが働かずにエラー画面で止まる。

番組リストでは、ルートの loader が画面の実装の取得と並べて API を取り始める。画面の実装が届いてから取ると、遅い回線では往復が直列に重なるためである。先読みするのは、サイト一覧・サービス一覧・予約スケジュールと、番組リストの最初の窓である。loader は画面と同じ queryKey で取るので、画面は取り直さない。そのために、窓の起点と上限は画面と先読みが同じ関数で求める。

先読みはルートに入るときだけ行う。入るときとは、URL を直接開くとき、再読み込みするとき、リンクから遷移するときである。画面内の URL の変更では行わない。変更のたびに行うと、staleTime を過ぎたあとに読み込み済みの窓をすべて取り直す。ジャンプ先の時刻付きと、広い画面のグリッドでは、番組リストの窓を先読みしない。サイト一覧・サービス一覧・予約スケジュールは、表示形式にも時刻にも依らないので、このときも先読みする。

録画一覧も、ルートに入るときに一覧の最初のページを先読みする。タブと検索の条件は画面と同じ関数で API の引数にするので、画面は同じキャッシュを使う。ルールで絞るときは、チップにルール名を出すのでルール一覧も先読みする。この先読みは、和文フォントを最初の画面の描画の後に読むことを前提にしている。データの到着から数えると、先読みで早く届いたデータがフォントの取得を早め、画面の実装と回線を取り合う。

リンクに触れたときの preload そのものでは、API を先読みしない。preload 済みのルートは、既定では 30 秒の間 loader を呼び直さない。そのため、ホバーしてからクリックで入ると API を先読みしない。これを避けるため、番組リストと録画一覧のルートに `preloadStaleTime: 0` を指定し、preload 済みでも入るときに先読みする。

<details><summary>根拠</summary>

- ルートの遅延読み込みと実ブラウザの配信確認: `web/src/routes.tsx`、`web/e2e/lazy-routes.mjs`「初期要求から未訪問画面を除く」
- リンクの hover・タッチでの先読み: `web/src/main.tsx`、`web/e2e/lazy-routes.mjs`「リンクの hover とタッチで遷移先の chunk を先に取得する」。録画一覧から録画詳細への初回の遷移は、先読みなし → ありで Desktop が 114 → 5 ms、Mobile が 501 → 366 ms だった。測ったのはクリックから見出しが DOM に入るまでの時間で、ページ内の時刻で測った各 5 回の中央値である。回線は Desktop が 10 Mbps・RTT 40 ms、Mobile が 1.6 Mbps・RTT 150 ms・CPU 4 倍とし、hover からクリックまでを 300 ms、タッチからクリックまでを 100 ms と置いた
- 開いた画面の実装の先読み: `web/vite-plugins/route-preload.ts`、`web/vite-plugins/route-preload.test.ts`。回線と CPU を実際に絞った main との比較で、スマホの LCP の中央値はホームが 6141 → 5197 ms、番組リストが 6288 → 4595 ms、録画一覧が 7075 → 5492 ms だった（各 5 組）。PC は 3 画面とグリッドで 245〜361 ms 縮んだ。スクリプトはスタイルシートの link より前に置く。後ろに置くと CSS の到着まで実行されず、同じ比較で縮み幅が小さかった（別の実行機で、スマホの 3 画面とも約 1.1 秒）
- 消えたチャンクの自動再読み込み: `web/e2e/lazy-routes.mjs`「消えたルート chunk は 1 回だけ自動で再読み込みして回復する」
- 自動再読み込みの後も失敗したときの再読み込みボタン: `web/e2e/lazy-routes.mjs`「自動再読み込みの後も失敗したら再読み込みボタンで回復する」
- 番組リストの API の先読み: `web/src/lib/programs-prefetch.ts`、`web/src/pages/programs-prefetch.integration.test.tsx`。回線と CPU を実際に絞った main との比較で、番組リストの LCP の中央値はスマホで 6852 → 6355 ms、PC で 1745 → 1609 ms だった（各 5 組）
- 録画一覧の API の先読み: `web/src/pages/recordings-list-query.ts`、`web/src/pages/recordings.test.tsx`「最初のページの先読み」。同じ比較で、録画一覧の LCP の中央値はスマホで 7207 → 6937 ms、PC で 1829 → 1739 ms だった。フォントをデータの到着から数えていたときは、スマホで 9610 → 11723 ms に遅くなった

</details>

## インターレースの解除

放送 TS の再生では、インターレースの絵をブラウザで解除してから見せる。mpeg2toh264 は MPEG-2 の絵をインターレースのまま H.264 にするので、解除しなければ動きの大きい場面に 1 行おきの縞が出る。

解除には、Mesa の `vl_deint_filter.c`（MIT）の動き適応型を WebGL2 へ移植したものを使う。mpeg2toh264 の上流が同梱する yadif は使わない。yadif のライセンスは LGPL-2.1-or-later で、使うと配布イメージに LGPL が入るためである。

解除した絵は、`<video>` の上に同じ矩形で重ねた canvas に描く。player が知らせる走査方式がプログレッシブの絵には何もしない。WebGL2 か `requestVideoFrameCallback` の無い環境でも、例外を投げずに何もしない。投げると、player が読み込みごと失敗するためである。どちらの場合も素の `<video>` が見える。

ピクチャーインピクチャーの窓には `<video>` の絵がそのまま出るので、解除されないはずである（未検証）。その間もページ内の canvas は解除した絵を描き続け、Chrome がピクチャーインピクチャーの再生中に出す表示を覆う。

<details><summary>根拠</summary>

- 実装: `web/src/lib/deinterlace.ts`。player には `web/src/lib/use-ts-session.ts` が常に渡し、切り替えの UI は無い
- 移植で変えたこと: `web/vendor/mesa-deint/README.md`
- 実ブラウザの判定: `web/e2e/ts-deinterlace.mjs`（[checks/playback.md](../../web/e2e/checks/playback.md)）
- 本番の録画（1440×1080i、15 分）: 30 秒おきに 1 フレームを原寸で読み、縞の画素の割合を素の映像と解除後で比べた。縞の画素は、中央の縦横半分の範囲で、上下の行との輝度の差の積が 400 を超える画素である。割合の大きい 3 か所は、92 s で 29.40% → 0.12%、152 s で 4.18% → 0.02%、182 s で 3.16% → 0.32% だった
- ピクチャーインピクチャー: 実 Chrome 158 と 29.97p の fixture で、ピクチャーインピクチャーに入っても canvas は visible のままだった。`requestVideoFrameCallback` は 2 秒で 56 回呼ばれた（インラインでは 59 回）。窓の画素は測っていない

</details>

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

本番コードが使う Zod 検証スキーマは、OpenAPI の `operationId` ごとに生成先を分ける。全操作をまとめた生成物を import すると、使わない response schema の初期化まで初期 JS に入るためである。生成するのは本番コードが使う query / body だけにする。制約は `openapi.yaml` から生成し、手書きで複製しない。全操作の `src/api/zod.ts` は E2E の fixture 契約検査用に残す。

本番用には Zod Mini を使う。検証する制約を変えずに、初期 JS に含まれるコードを減らすためである。E2E 用の完全版は Zod Classic のままにする。E2E は配信しないので軽くしても得るものが無く、Mini では fixture の契約違反の `message` が `Invalid input` になり、何に違反したかが報告から消えるためである。

<details><summary>根拠</summary>

- 操作ごとの生成設定: `web/orval.config.ts` の `operationZod`
- 完全版と Zod Classic を本番コードから import しない検査: `web/tests/zod-runtime-import-boundary.test.ts`
- Mini と Classic の受理・拒否と出力の一致: `web/tests/zod-runtime-equivalence.test.ts`
- 静的 entry 内の Zod 生成物の renderedLength: 分割前 108,308 B、分割後 6,042 B（orval 8.49.0。ルートを遅延 import にしたビルドのモジュールメタデータ）
- 静的 entry（`index-*.js`）の転送量: Mini への切り替え前 216,617 B、切り替え後 199,040 B。Chrome for Testing 158 と Lighthouse 13.7.0 で 7 条件を各 5 回測り、全標本が同じ値だった（zod 4.6.7、orval 8.49.0）。
- 契約違反の報告: `web/e2e/lib.mjs` の `validateFixturesOrExit` は issue ごとに `path` と `message` を並べる。範囲外の整数への `message` は、Classic が `Too big: expected number to be <=200`、Mini が `Invalid input`（zod 4.6.7 で実測）

</details>

### 3. 番組表グリッドのエコシステム

番組表グリッドはこのアプリ最大の UI 課題で、数十チャンネル x 24 時間の巨大な仮想スクロール面になる。TanStack Virtual でも canvas でも、この規模の実装例とライブラリの厚みは React が頭一つ抜けている。Vue 3 や Svelte 5 でも成立する領域なので、決定打はエコシステムの厚みである。

### 4. フォントは英数字と和文で 2 書体を使い分ける（Geist は廃止しない）

英数字は Geist、和文は Noto Sans JP の 2 書体を使い、Geist は廃止しない。Geist はかなと漢字の字形を持たないので、単独指定のままでは和文が指定していないシステムフォールバックで描画される。数字の等幅は Geist が担う。この形は実ブラウザの実測で裏付けてある。

#### 書体の足し方

Geist を廃止せず、サンセリフ指定の先頭に残したまま Noto Sans JP を足す。フォールバックは文字単位で解決されるので、指定を 1 回変えるだけで英数字と和文の両方に適用される。

この UI は本文のほぼ全部が和文だが、Geist はかなと漢字の字形を持たない。ファビコンは既に Noto Sans JP Black で、書体は既に意匠の一部になっている（[branding.md](branding.md)）。

並びの権威は CSS のサンセリフ指定にある。フォールバックの解決は文字単位で、要素単位ではない。1 つのテキストノードの中でも、グリフを持つ最初のフォントが文字ごとに選ばれる。そのため、英数字と和文の使い分けをコンポーネント側の条件分岐で書く必要は無く、指定を 1 回変えるだけで両方に適用される。Geist が字を持つ記号（①〜⑨、〜、→、● など）は、和文の中でも Geist の字形になる。和文のシステムフォント（ヒラギノ / 游ゴシック / メイリオ）は、Noto Sans JP のダウンロード中とダウンロード失敗時の保険である。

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

和文フォントの表示は swap のままにし、2 書体、文字単位のフォールバック、tabular-nums も変えない。変えたのは配信だけで、Noto の @font-face をメイン CSS から分け、最初のデータの描画の後に読む。ほかに比べた代替案は、どれも得られる改善より代償（CLS の増加、FCP の遅れ、新しいビルド依存、欠字）の方が大きかった。

次の表は、Noto をメイン CSS から分ける前の 2026-12-03 の main のビルドで測った。転送量は `vite preview` が返す gzip の量で数え、ページはキャッシュなしで読み込んだ。モバイルは 390×844、1.6Mbps・RTT 150ms・CPU 4 倍。デスクトップは 1350×940、10Mbps・RTT 40ms・CPU 1 倍。データは `web/e2e/design-fixtures.mjs` の応答。計測スクリプトはリポジトリに入れていない。

| 項目 | 値 |
|---|---|
| メイン CSS（描画を止める）の転送 | 52,366 B（生 205,302 B） |
| うち Noto の @font-face の分 | 約 31,600 B（gzip） |
| 1 画面の転送フォント（`/` モバイル） | 394,744 B（17 個） |
| 1 画面の転送フォント（`/recordings` モバイル） | 497,472 B（22 個） |
| Noto の字種別チャンク（124 個）の合計 | 5,473,652 B（約 5.2 MiB。取得されるのは画面の字種の分だけ） |
| 単一バイナリ（Noto あり / なし） | 75,625,954 B / 69,978,802 B（+5,647,152 B、約 5.4 MiB） |
| dist 全体の見かけの大きさ | 8,206,672 B（138 ファイル） |

番組表グリッドは測っていない。字種の多い画面ほど取得されるチャンクが増える。Noto を導入したときの計測では、語彙 70 種程度のデータで番組表グリッドまで開くと 37 個 / 約 700KB だった。そのため「unicode-range 分割だから初期ロードは小さい」とは断言しない。

フォントはビルド成果物に含まれ、go:embed 配信でも S3+CDN 配信でも同じものを配る（[assets.md](assets.md)）。go:embed では、Noto の字種チャンクの分だけ単一バイナリが大きくなる。

今でも浮かぶ案と、測って分かった失敗は次のとおり。以下の CLS は、スロットル有りのモバイル `/recordings`（各 5 回の中央値）の値である。

- Noto の CSS を `media="print"` で先読みする。FCP は縮まない。CLS の中央値は現行と同じ（Noto 遅延で 0.1042、全遅延で 0.0909）だが、遅延時に 0.2 を超える回があった（Noto 遅延で 5 回中 1 回が 0.2160、全遅延で 5 回中 2 回が 0.2027）。
- Noto の CSS を JS で挿入する、または動的 import で読む。録画行の高さの確保と英数字の代わりの書体を入れる前は、データのある画面で CLS が増えた。JS 挿入では遅延なしでも CLS が 0.0909 から 0.1212 に上がり、動的 import では `/recordings` モバイルの CLS が 0.104 になった。両方を入れた後に測り直し、最初のデータの描画の後に動的 import で読む形で採った。
- 書体の wght を 400〜600 に絞る。転送は約 9% 減る（`/` 358,308 B、`/recordings` 451,460 B）が、ビルドに fontTools が要る。
- 400・500・600 の静的インスタンス。転送量は画面で逆に振れる（`/` は +9%、`/recordings` は −21%、`/search` はほぼ同じ）。メイン CSS の @font-face が 372 個増え、モバイルの FCP が約 290 ms 遅れる。
- 字の範囲に絞ったサブセット。任意の番組名の字が欠ける。
- Geist の preload。遅延なしでは CLS が 0.0909 から 0.0670 に下がるが、全フォントが遅れる条件では 0.1433 に上がる。遅延なしの利得は、遅延時の悪化と引き換えになる。
- Noto の字種チャンクを preload する（画面の字種のチャンク 21 個）。モバイル `/recordings`（スロットル有り）の FCP が 5,516 ms になり、現行の 2,808 ms より遅れる。

<details><summary>根拠</summary>

- 転送量の出典: `vite preview` が返す gzip 転送量。Go 配信も gzip に固定されている（`internal/api/compression.go`）。
- 字の範囲の分割: `@fontsource-variable/noto-sans-jp` の `unicode-range`
- 判定の実装: `web/e2e/font-delivery.mjs`（① 任意字種の欠字、② `font-display`）。2 書体と tabular-nums は `web/e2e/checks/design.md` の `design-appearance.mjs`。

</details>

#### 差し替えで録画行を動かさない

モバイルの録画一覧では、行のメタデータに 2 行ぶんの高さを先に確保する。Noto に差し替わるとメタデータが 1 行から 2 行に折り返し、その行より下の全行が一度に動くためである。3 行以上になる行は隠さずに伸ばす。カード表示とデスクトップでは確保しない。

代償として、1 行に収まる行ではメタデータの下に 24px の空きが残る。シリーズハブのエピソード一覧も同じ行の部品を使うので、同じように確保する。

macOS で測ると、差し替えで行を動かしていたのは和文ではなく英数字だった。Noto だけを遅らせても CLS は 0 のままで、ヒラギノと Noto は和文と約物の幅が同じだった。Geist も遅らせると、英数字がヒラギノから Geist に替わり、録画管理の要約の幅と行の題名の高さが変わる。

そこで英数字の代わりの書体として、Arial の幅と縦の計量を Geist に合わせた書体を Geist のすぐ後ろに置く。tabular-nums の数字は Geist の方が広いので、数字と太字は別の面で合わせる。この書体を足した前後の CLS（各 5 回の中央値）は次のとおりで、残った 0.0042 はデータの到着で見出しが動く分である。FCP は変わらなかった。

| 回線と CPU | 遅らせる書体 | 足す前 | 足した後 |
|---|---|---|---|
| 絞らない | 無し | 0 | 0 |
| 絞らない | Noto | 0 | 0 |
| 絞らない | 全部 | 0.0312 | 0 |
| 絞る | 無し | 0.0231 | 0.0042 |
| 絞る | Noto | 0.0364 | 0.0042 |
| 絞る | 全部 | 0.0189 | 0.0042 |

回線を絞ると、遅らせなくても Geist は約 4 秒後に届き、0.019 動いていた。代わりの書体の幅は、太さ 400 と 700 では英字と数字とも Geist との差が 0.1% 以内である。Arial に中間の太さが無いので、500 は 2.1% 狭く、600 は 2.1% 広い。数字は Arial の 1.09〜1.15 倍に拡大するので、Geist が届くまでは英字より少し大きく見える。

代わりの書体が受け持つ字は、@fontsource-variable/geist の latin の unicode-range の内側で、Geist が字を持つ符号位置だけにする。Geist に字が無い ―（U+2015）や ‼（U+203C）などを範囲に入れると、Geist が届いた後も次の候補の Arial が先に描き、欧文の字形になる。範囲に入れない字は、Geist に無ければ次の候補の Noto Sans JP／ヒラギノの字形で描かれる。Geist の latin 以外の面（geist-extra）にある ①〜⑨、〜、→、● なども範囲の外である。これらは Geist の面が届くと描く書体が替わり、幅が変わりうる。

測ったのは macOS（ヒラギノ）だけで、Windows（游ゴシックとメイリオ）は測っていない。英数字の代わりの書体は Arial なので Windows でも同じ計量になるが、和文の差し替えで動く量は未測定である。Arial の無い端末（Android など）では代わりの書体が外れ、今までどおりの見た目になる。

Safari（iOS の全ブラウザを含む WebKit）での CLS は未測定である。`size-adjust` には対応するが、縦の上書き（`ascent-override`・`descent-override`・`line-gap-override`）には対応しない。そのため縦の計量は Arial 本来の値に `size-adjust` を掛けたものになり、Geist とは合わない。

<details><summary>根拠</summary>

- 確保の実装: `web/src/components/recording-row.tsx` の `recording-row-metadata`
- 判定: `web/e2e/recording-row-font-stability.mjs`
- 英数字の代わりの書体: `web/src/index.css` の `Geist Fallback`。並び・受け持つ字の範囲・縦の計量は `web/tests/font-tokens.test.ts` が見る。範囲については Geist の latin の内側にあること、期待の一覧と一致すること、Geist に無い ―（U+2015）などを含まないことを確かめる
- 表の CLS は Geist 5 と Noto Sans JP 5 の値である。範囲を絞る前の CSS で測ったもので、測り直していない。計測した `/recordings` では外した字が描かれないので、値は変わらないと見ている。`web/src` と `web/e2e/design-fixtures.mjs` を符号位置で走査し、外した字が無いことを確かめた。例外は `web/src/index.css` のコメントと、Geist が描く † を含む `toaster.test.tsx` だけである
- Safari が縦の上書きに未対応なこと: [WebKit Bug 219735](https://bugs.webkit.org/show_bug.cgi?id=219735)（未解決）
- CLS の計測: `web/e2e/performance/font-fallback.mjs`。GitHub Actions の Lighthouse benchmark で `font-fallback` を選ぶ
- 計測の手順: [lighthouse.md](../runbook/lighthouse.md)「webfont の遅延時の CLS を macOS で測る」
- 測った環境: GitHub Actions の macos-15、Chrome、390×844、遅延 3 秒。絞る条件は RTT 150 ms・下り 1.6 Mbps・CPU 4 倍
- 計量の実測（100px、tabular-nums）: 英字の見本は Geist 2,074、Arial 1,996、代わりの書体 2,075。数字の見本は Geist 1,953、Arial 1,829、代わりの書体 1,953。数字の見本の Geist の値は Geist 5 で測ったものである。Geist 6 では見本の 〜 が Geist の字形になり、約 15px 狭くなる（1,938）。数字そのものの幅は変わらない
- 縦の計量: Geist は ascent 100.5%、descent 29.5%、line-gap 0。代わりの書体はこれを size-adjust で割った値を持つ
- 確保しない幅: Tailwind の `md` 以上（`md:min-h-0`）
- 確保しないときの行の高さ: 412px の実ブラウザで 69px から 89px に変わる（同じ判定の変異で測った）
- 空きの高さ: 確保は 44px、1 行のメタデータは 20px（412px の判定のログ）
- Lighthouse のモバイル `/recordings`（同じ実行機で各 5 回、`web/e2e/performance/seed.sql` のデータ）: CLS の中央値は確保前 0.2241、確保後 0.0537。録画行全体が寄与 0.1 以上ずれた回は 5 回中 5 回から 0 回になった

</details>

#### 和文フォントは最初のデータの描画の後に読む

Noto の @font-face はメイン CSS から別の CSS に分け、最初の画面のデータを描いた後に読む。待つのは、最初の画面を描いてから最長 3 秒である。

待ちは、ルーターが最初の画面を描いた知らせ（`onRendered`）から始める。遅延読み込みの画面では、その JS が届いて描かれた後である。API の応答が画面を描いてから 3 秒を超える回線では、応答を待たずに Noto の CSS を読み始め、API や画像と帯域を取り合う。

以前は 3 秒を `main.tsx` の評価時から数えていた。遅い回線では画面の JS を取るだけで 3 秒が過ぎ、録画一覧では API の応答より先に Noto の字種チャンクが帯域と接続を取っていた。画面の JS の取得中は、殻のクエリだけで「落ち着いた」とみなすこともあった。

メイン CSS に置くと、モバイル回線では Noto の字種チャンク（1 画面 0.5〜0.7 MB）が最初の通信になり、API と画像の帯域を奪う。Lighthouse は、実測の LCP より前に始まった通信を LCP までの経路に含めて推計する。そのためスマホでは、FCP・TBT・CLS がほぼ満点でも LCP だけで点を落としていた。

読み始めるのは、取得中のクエリが無く、どれかのクエリが応答を持った状態が 2 フレーム続いたときである。番組リストは site の応答を描いた後に番組のクエリを始めるので、1 回目の応答の直後に読むと、行の題名より前に字種チャンクが並ぶ。読み込みに失敗しても、和文はシステムフォントで描かれる。

再訪問では待たない。CSS の取得（woff2 は待たない）に一度成功したら localStorage（キー `rokuban.japanese-font-loaded`）に印を付け、次回からは起動時にすぐ読む。印が無い、または localStorage が使えない・例外を投げる環境では、上の初回と同じくデータの描画を待つ。印は CSS を取れたことしか示さない。Noto は字種ごとのチャンクに分かれているので、それまでに開いた画面に無かった字（番組名は日々変わる）の、一度も取っていないチャンクや、HTTP キャッシュから消えたチャンクは、起動時に取りに行き、API や画像と帯域を取り合う。それでも、印を使わなければ再訪問でも毎回システムフォントから Noto への切り替えとシフトが起きるので、起動時に帯域を取り合うこの欠点を承知で受け入れる。

Lighthouse の点（Ubuntu の実行機、各 5 回の中央値）は次のとおりである。

| 条件 | 分ける前 | 分けた後 |
|---|---|---|
| モバイル `/` | 81 | 92 |
| モバイル `/programs`（リスト） | 74 | 84 |
| モバイル `/recordings` | 74 | 79 |
| デスクトップ `/` | 98 | 99 |
| デスクトップ `/programs`（リスト） | 95 | 97 |
| デスクトップ `/recordings` | 94 | 97 |
| デスクトップ `/programs`（グリッド） | 95 | 98 |

macOS の実ブラウザで回線と CPU を絞って測ると、`/recordings` の LCP は 3,880 ms から 3,408 ms に縮んだ（各 5 回の中央値）。FCP も 3,648 ms から 3,252 ms に縮んだ。この計測の CLS は根拠にしない。計測（`font-fallback.mjs`）は、Geist の woff2 が返った後に `document.fonts.ready` を待ち、そこから 1.5 秒だけ観測して終えていた。データの描画の後に出る Noto の要求は待っていなかったので、Noto を遅らせる条件と回線を絞る条件では、Noto の到着が観測の窓の外に出ていた。

そのため、webfont を遅らせる 3 条件とも CLS が 0.0042 のままで書体由来のシフトが 0 という結果は、Noto の差し替えによるシフトを見ていない可能性があり、採らない。待ちは直したが、macOS での測り直しは済んでいない。LCP と FCP は Noto の到着より前に決まる値なので、この不備の影響を受けない。

Ubuntu では CLS が少し増える。デスクトップのグリッドは 0.011 から 0.067 に、モバイルの `/recordings` は 0.006 から 0.045 になった。動いたのは、ヘッダーの右側の操作部と、録画一覧の絞り込みのボタンである。和文がシステムフォントから Noto に替わる時点が、データを描いた後に移ったためである。ヒラギノの無い Linux だけで起き、どれも 0.1 を下回る。

Windows（游ゴシックとメイリオ）は測っておらず、未解決である。両書体は縦の寸法が Noto と大きく違うので、和文の差し替えによる CLS が Linux より増える恐れがある。対策の候補は、和文のフォールバック書体の計量を Noto に合わせる @font-face（`ascent-override` など）と、シフトした要素の高さの固定である。どちらも実装していない。Linux の増加（上の 0.045 と 0.067）と合わせて、macOS と Windows で測ってから、どちらの対策を採るかを決める。

<details><summary>根拠</summary>

- 実装: `web/src/lib/japanese-font.ts`（読み始める時機）、`web/src/fonts-ja.css`（Noto の import）、`web/src/main.tsx`
- 単体テスト: `web/src/lib/japanese-font.test.ts`。import の置き場所と呼び出しは `web/tests/font-tokens.test.ts`
- e2e の待ち: `web/e2e/lib.mjs` の `fontsSettled`。`document.fonts.ready` だけでは Geist しか待たないので、Noto の面が入るまで待つ。`font-fallback.mjs` も Noto の woff2 の要求が出るのを待ってから `fontsSettled` を呼ぶ
- Lighthouse: GitHub Actions の Lighthouse benchmark（`lighthouse`）。分ける前は main 相当、分けた後はこのブランチ。動いた要素と原因（Web font loaded）は標準出力の `diagnosis` の `layoutShifts`
- macOS: 同じワークフローの `font-fallback`（main との交互の比較）。LCP と FCP の値の出典で、CLS は上のとおり根拠にしない
- 分けた後の転送: メイン CSS 19.1 KB、Noto の CSS 33.6 KB（gzip、`pnpm build` の表示）

</details>
