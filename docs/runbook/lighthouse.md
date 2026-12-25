> [runbook.md](../runbook.md) の一部。索引から辿る。

## 本番ビルドの Lighthouse 計測

**主画面の初回表示を、実 API と通常版 Google Chrome で計測する。** 通常の PR CI や、API を差し替えるブラウザテストとは別に実施する。録画ライブラリや本番 DB は使わない。

### 準備と実行

作業用のツールと専用ブラウザを揃え、計測専用の環境を起動する。

Node.js と Go はリポジトリ指定の版を使う。Corepack、PostgreSQL 17、`libx264` が有効な ffmpeg、ffprobe、Google Chrome の実行ファイルを用意する。PostgreSQL は `btree_gist` を含む通常の配布物を用意する。パッチ版は問わず、実際の版は `summary.json` に残る。ロケールは Linux では C.UTF-8、macOS では en_US.UTF-8 を使う。

PostgreSQL のコマンドが PATH にない場合は `PG_BIN_DIR` にメジャー版 17 の bin ディレクトリを指定する。管理者ではなく通常ユーザーで実行する。別のベンチマークやビルドは、同じホストで並行させない。

```sh
# リポジトリのルートから。Chrome の場所と期待する完全な版を指定する。
npm --prefix web/e2e/performance ci
npm --prefix web/e2e/performance run measure -- \
  --chrome "$CHROME_BINARY" --chrome-version "$CHROME_VERSION"
```

ハーネスの判定ロジックのテストは web の `pnpm test` に含まれる。

実行するコミットは変更のない状態にする。ハーネスはそのコミットから本番ビルドを作る。専用クラスタにマイグレーションと seed を適用し、終了時にプロセスと作業領域を片付ける。ログと計測成果物は開始時に表示したディレクトリに残る。`--out` でも未作成の出力先を指定できる。

録画 1 万件、100 シリーズ、48 局、EPG 18,432 件、予約 200 件を用意する。録画題名は合成だが、かな・漢字・英数字や異体字を含む。16 種の合成フル HD 動画から本体画像と 672×378 の画像を作る。画面は、実物と同じ GET・Range・SSE 経路で画像、録画、通知を受け取る。

チューナーと録画ワーカーは起動しない。録画再生はローカル置き場の MP4 を使う。この結果はライブ視聴や S3 配信の性能を示さない。

### GitHub Actions で実行

専用ワークフローは、通常の PR 検査とは別に起動する。GitHub の Actions で「Lighthouse benchmark (opt-in)」を選び、「Run workflow」から対象の ref を指定する。

Ubuntu 24.04 ランナーでは、固定した通常版の Chrome for Testing を仮想ディスプレイ付きで起動する。PostgreSQL 17 は PGDG のパッケージを使い、実際の版を成果物に記録する。

ジョブの概要と成果物に、各条件の結果が残る。`below-target` は全条件を計測できた上での未達で、ジョブは成功扱いにならない。`invalid` は計測または検証に失敗した状態である。未達や失敗でも、残せた生のレポートとログを取得できる。

### 記録と読み方

ホーム、番組リスト、録画一覧のモバイルとデスクトップを測る。デスクトップでは番組グリッドも測る。各条件を 5 回ずつ逐次実行する。計測前に本番 API を通して呼び出し、DB やファイルを暖める。Lighthouse の標本ごとに Chrome の専用プロファイルを作り直す。

モバイルは 412×823、1,638.4 Kbps、150 ms RTT、CPU 4 倍の遅さを指定する。デスクトップは 1350×940、10,240 Kbps、40 ms RTT、CPU 1 倍である。いずれも Lighthouse 13 の標準と同じ値で、通信と CPU の値は `mobileSlow4G`・`desktopDense4G` に当たる。Lighthouse の時間は、これらの条件への推計であり、localhost の実経過時間ではない。

生の HTML と JSON、全標本、最低・中央値・最高を出力する。失敗した標本も記録し、成功分だけに絞った合格判定はしない。設定、bundle、実画面の検証を通り、各条件のスコア中央値が 91 以上なら合格とする。終了コード非 0 は実行失敗または未達であり、`summary.json` で区別する。

成果物を取得できないときのために、標準出力にも原因の手がかりを出す。各標本の行には、FCP・Speed Index・LCP・TBT・CLS の値と、それぞれの点を並べる。各条件の 1 回目は `diagnosis` の行に、LCP の要素と内訳、節約の大きい監査、メインスレッドの内訳、CLS を作ったシフトの要素と原因を出す。実測の LCP より前に始まった通信も、種類別の量と大きい順に出す。Lighthouse の推計は、この通信を LCP までの経路に含めるためである。同じ通信を始まった順の時刻表にも出す（最大 40 件）。ページが要求した時刻、通信の開始と終了、量、優先度を並べるので、どの往復が直列に重なり、どの要求が接続の空きを待ったかが読める。時刻表が上限で切れたときは、LCP の直前に始まった 12 件も `lastBeforeLcp` に出す。

`lowPriorityImages` は、LCP より前に始まった優先度の低い画像の数と量である。Lantern の悲観的な経路はこれを含め、楽観的な経路は LCP の種類によって除く。`lcpCandidates` は、トレースの LCP の候補の時刻・種類・面積を、最後の 8 件まで並べる。候補の取り消しは `invalidate` として並ぶ。取り消された候補は LCP にならないので、最後の候補が実測の LCP とは限らない。これらは合否に使わない。

操作の証跡は別に残す。ホームの再訪と再生画面への SPA 遷移は、初回表示の点数に混ぜない。番組の選択と矢印移動、録画一覧のスクロールと検索も確かめる。最後に DB を更新し、実 SSE による画面の更新を確認する。

GitHub Actions の実行機は、回ごとに違う機種に割り当てられる。TBT は観測した処理時間を CPU の倍率で伸ばした推計なので、実行機の速さで大きく変わる。番組リストに関わる変更の無い main の 4 回では、モバイル番組リストの TBT 中央値が AWS の実行機で 141 ms、Azure の実行機で 196 ms から 350 ms だった。点数は 78 から 86 まで動いた。1 回の実行の中の 5 標本は、どれも揃っていた。

このため、別々の実行の点数や TBT の差を、そのまま変更の効果としない。ログの先頭の `Host CPU:` は実行機の CPU の型番である。各標本の行の `benchmark=` と `summary.json` の `benchmarkIndex` は、Lighthouse が測った CPU の速さである。別々の実行を比べるときは、この 2 つが近いことを先に確かめる。近くなければ、その差は変更の効果と区別できない。変更の効果を確かめるときは、次の節のとおり同じ実行機で main と交互に測る。

比較には、実行機、各ツールの版、Chrome の起動方法、同じハーネスを揃える。実行条件とコミットは `summary.json` に残る。Lighthouse は `web/e2e/performance/package.json` で固定した版だけを使い、レポートの版が異なる標本は無効にする。`--headless` は通常版 Chrome 自体の画面なし起動であり、Chrome Headless Shell ではない。画面付きの結果と混ぜない。

### 7 条件を main と同じ実行機で比べる

変更の効果は、main との分岐点とこの枝を、同じ実行機で交互に測って確かめる。実行機の速さの差は、同じ回に続けて測った 2 つの差から消える。

GitHub Actions の入力で `lighthouse-compare` を選ぶ。この枝と main の分岐点を別の作業ツリーに取り出し、`--base` でハーネスに渡す。分岐点の環境は、分岐点の木の `environment.mjs` が作る。ビルド、マイグレーション、seed、fixture の検査は、それぞれの木の版で行う。このため、スキーマや fixture を変える枝でも比べられる。2 つの環境は別々の PostgreSQL と作業場所を持ち、計測の間はどちらも動かしておく。

計測の手順は、両方ともこの枝の `browser.mjs` と `protocol.mjs` を使う。画面の準備ができたかの判定だけは、それぞれの木の fixture の値で行う。各回の各条件で 2 つを続けて測り、先に測る側を同じ条件の中で回ごとに入れ替える。操作の確認は枝の側だけで行う。

ローカルでは、次のように分岐点を取り出してから測る。測り終えたら `git worktree remove /tmp/lighthouse-base` で作業ツリーを消す。

```sh
git fetch origin main
git worktree add --detach /tmp/lighthouse-base "$(git merge-base origin/main HEAD)"
npm --prefix web/e2e/performance run measure -- --chrome "$CHROME_BINARY" \
  --chrome-version "$CHROME_VERSION" --base /tmp/lighthouse-base
```

結果は合否を出さず、全標本が揃えば `comparison`、欠けがあれば `invalid` とする。`summary.json` の各条件には、2 つの最低・中央値・最高と、同じ回の差（枝 − 分岐点）の中央値が入る。標準出力の各標本の行は `base` か `change` で始まり、最後の `compare` の行に条件ごとの差が出る。ジョブの概要の表も、点数・LCP・TBT の差の中央値を示す。

アプリが同じ 2 つの木を比べた実行では、7 条件とも点数の差の中央値が 0 だった。LCP の差の中央値は 60 ms 以内だった。一方、デスクトップの番組リストの LCP の中央値は 1,168 ms と 894 ms に分かれた。標本が 2 つの値に割れるためで、同じ回の差では 3 ms だった。このため、効果は 2 つの中央値の差ではなく、同じ回の差の中央値で読む。

#### 回線と CPU を実際に絞って比べる

Lighthouse の推計は、実測の LCP より前に始まった通信を全て LCP の経路に数える。このため、推計だけ縮んで実際の表示は早まらない変更がありうる。実時間でも効くかは、Chrome に実際に絞らせて比べる。

GitHub Actions の入力で `lighthouse-compare-devtools` を選ぶ。ローカルでは `--base` に `--throttling devtools` を足す。Lighthouse の `throttlingMethod` を `devtools` にし、Chrome が回線と CPU を実際に遅くする。値は Lighthouse 13 の `mobileSlow4G` の DevTools 用の値と同じである。モバイルは要求ごとの遅延 562.5 ms、下り 1,474.56 Kbps、上り 675 Kbps、CPU 4 倍の遅さにする。`desktopDense4G` には DevTools 用の値が無い。デスクトップは同じ補正を当て、遅延 150 ms、上下 9,216 Kbps、CPU 1 倍にする。

この方式の FCP・LCP は観測した時間そのものである。比較の行と概要の表には、画面の内容が揃うまでの観測時間 `ready` も出す。ホームでは大きなサムネイルと再生の操作が揃った時点、録画一覧では最初のサムネイルが読めた時点である。番組リストとグリッドでは、計測用の番組が見えた時点である。点数は同じ採点で出すが、合否は推計の方式だけで決め、この方式は比較と診断にだけ使う。CPU の遅さは実行機の速さに倍率を掛けたものなので、同じ回の差の中央値で読む。

### 番組リストの TLS 通信を比較する

番組リストの初回表示が通信方式で変わるかを、通常の点数とは別に調べる。

GitHub Actions の入力で `tls-transport` を選ぶと、モバイル番組リストだけを測る。既定の `lighthouse` とは別の診断であり、Lighthouse の点数や合否は出さない。

同じ実 API と試験用 TLS プロキシで HTTP/1.1 と HTTP/2 を交互に実行し、最初の番組が操作できるまでを測る。同じ回の HTTP/1.1 と HTTP/2 の標本を 1 組として比べる。1 組でも、取得した 6 時間窓・最初に表示した番組・転送量のどれかが食い違えば、実行全体を無効にする。窓は正時で切り替わるので、正時の直前には組を始めず、正時を過ぎるまで待つ。

帯域と遅延は CDP で実際の通信に設定する。CDP の遅延は、各要求の送信から応答ヘッダの受信までに最低限掛かる時間である。TCP と TLS の接続確立には掛からない。そのため、この比較の HTTP/2 の短縮には、HTTP/1.1 が接続を追加で張る分の往復が入らない。

ローカルでは Linux に OpenSSL と `certutil` を用意し、通常版 Chrome を指定する。`--fixture-only --tls-pair` は、Chrome を使わず TLS 経由の配信と通知を検証する。

```sh
npm --prefix web/e2e/performance run measure -- \
  --tls-pair --chrome "$CHROME_BINARY" --chrome-version "$CHROME_VERSION"
```

試験用の証明書は計測用 Chrome の一時ディレクトリでだけ信頼する。成果物には検証と測定の記録を残し、証明書の秘密鍵は含めない。この結果は配備先の TLS プロキシを測ったものではない。

### 番組表の取得窓と先読みを比較する

番組表の初回表示を、取得窓の幅や先読みがどれだけ左右するかを調べる。

GitHub Actions の入力で `epg-window` を選ぶ。ローカルでは次のコマンドを使う。

```sh
npm --prefix web/e2e/performance run measure -- \
  --epg-window --chrome "$CHROME_BINARY" --chrome-version "$CHROME_VERSION"
```

計るのは、画面内の番組が操作できるまでの実時間である。Lighthouse の点数と LCP は使わない。回線と CPU は CDP で制限する。時間は、番組 API の発行まで、応答待ち、圧縮後の転送、`JSON.parse`、描画に分ける。翌日への日付移動と、ブラウザを使わないサーバーの応答時間も取る。日付移動は、描いた行が呼ぶフォントの取得が静まってから始める。HTTP/1.1 では、その直後の要求は接続の空きを待つためである。

比較する版は、製品のソースの一時コピーから作る。窓を縮めた版、リストの窓を広げた版、番組 API を先読みする版、グリッドの窓を 2 段に分けず 1 回で取る版である。製品の取得窓は変えない。局数と説明文の違うデータを用意し、反復した説明文だけで圧縮率を良く見せないようにする。

番組が欠けた応答、圧縮されていない応答、回線制限が効いていない標本は無効にする。1 件でも欠けた条件があれば、実行全体を無効にして判定を出さない。窓の変更や先読みを提案する閾値は `web/e2e/performance/epg-protocol.mjs` が持つ。

### ホームの時系列を main と比べる

ホーム（見る）の主画像、LCP、再開フレームのコマが出る時刻、動画の受信量を、main との分岐点とこの枝のビルドで比べる。

GitHub Actions の入力で `home-timeline` を選ぶ。この枝と main の分岐点を別の作業ツリーに取り出し、両方をビルドして交互に測る。枝が main に遅れていても、main 側の変更は差に混ざらない。条件は Mobile 相当と Desktop 相当の 2 つである。場面は、通常の `typical` と、動画と新着の小画像を止めた `no-video-small` を使う。後者は、主画像と帯域を分け合うものが無いときの下限として読む。ローカルでは、次のコマンドで分岐点を取り出し、両方をビルドしてから測る。

```sh
git fetch origin main
git worktree add --detach /tmp/home-base "$(git merge-base origin/main HEAD)"
(cd /tmp/home-base/web && pnpm install --frozen-lockfile && pnpm build)
cd web
pnpm build
node e2e/performance/home-timeline.mjs --chrome "$CHROME_BINARY" \
  --dist base=/tmp/home-base/web/dist --dist change=dist --scenario typical --scenario no-video-small
```

測り終えたら `git worktree remove /tmp/home-base` で作業ツリーを消す。

API とメディアは固定応答なので、実 DB の処理時間は含まない。値は Lighthouse の推計ではなく、回線と CPU を CDP で絞った実時間である。

### よく使う場面の速さを測る

自宅の LAN で普段使うときの速さを、回線を絞らない実時間で測る。Lighthouse の点数とは別に、再訪と画面遷移と API の時間を見る。

GitHub Actions の入力で `common-paths` を選ぶ。本番と同じ構成を起動し、ホームの初回、各画面の再訪、ホームからナビゲーションで移る画面遷移を測る。端末は Desktop 相当と Mobile 相当に、CPU を 4 倍遅くした Mobile 相当を加えた 3 つである。画面の準備は、その操作で始まった画面の取得がすべて終わって 2 フレーム描いた時点とする。続けて、各画面が出した API を Node から 30 回ずつ取り直し、時間と応答の量を出す。

入力で `common-paths-compare` を選ぶと、main との分岐点の本番ビルドを同じ DB に向けてもう 1 つ起動し、回ごとに順番を入れ替えて 7 回ずつ交互に測る。表は中央値と差である。`common-paths-profile` を選ぶと、CPU を 4 倍遅くした Mobile 相当で各画面を 3 回ずつ記録する。JS の関数ごとの自己時間と、描画のスレッドのイベントごとの自己時間を出す。

```sh
cd web
node e2e/performance/common-paths.mjs --chrome "$CHROME_BINARY" --samples 5
node e2e/performance/common-paths.mjs --chrome "$CHROME_BINARY" --samples 7 --base "$(git merge-base origin/main HEAD)"
node e2e/performance/common-paths.mjs --chrome "$CHROME_BINARY" --profile 3
```

本番のバンドルは圧縮されているので、関数の位置は同じコミットを `pnpm exec vite build --sourcemap --outDir /tmp/dist` でビルドして元のソースへ戻す。自己時間には、その関数が強制したレイアウトの時間も入る。どのみち要るレイアウトが付いているだけのこともあるので、直す前に比較で差を確かめる。

失敗した回は数えて次の回へ進み、表の回数に出る。画面を読み直したときは、新しい文書が出した取得だけを待つ。前の文書が出しかけていた取得は取り消され、Chrome は終わりを知らせないためである。

### webfont の遅延時の CLS を macOS で測る

Geist と Noto Sans JP の到着を遅らせ、差し替えで録画一覧が動く量を main との分岐点とこの枝で比べる。

GitHub Actions の入力で `font-fallback` を選ぶ。和文の代わりの書体は OS ごとに違うので、ヒラギノのある macOS の実行機で回す。分岐点とこの枝を両方ビルドし、まず書体ごとの幅と縦の計量を出し、次にモバイルの `/recordings` を 5 回ずつ交互に測る。条件は、回線と CPU を絞らない `none` と絞る `mobile`、遅らせる woff2 が無い `none`、Noto だけの `noto`、全部の `all` の組み合わせである。遅らせる量は 3 秒である。

シフトは、woff2 の応答が届いてから 300 ms 以内なら書体由来、それ以外はデータ由来として分けて出す。各条件の 1 回目は、大きい順に 3 件のシフトの時刻と動いた要素も出す。合否は付けない。ローカルでは、分岐点を `/tmp/font-base` に取り出して両方をビルドしてから、次のコマンドで測る。

```sh
cd web
node e2e/performance/font-fallback.mjs --probe --dist base=/tmp/font-base/web/dist --dist change=dist
node e2e/performance/font-fallback.mjs --dist base=/tmp/font-base/web/dist --dist change=dist --samples 5
```

測り終えたら `git worktree remove /tmp/font-base` で作業ツリーを消す。

### 失敗した場合

通常版 Chrome を起動できない環境では、別のホストを使う。

`--fixture-only` は Chrome なしで DB、API、配信を検証する。`--diagnostic --samples 1` なら参考値を取れるが、合格の根拠にしない。どちらもスコアの未達を「達成」に置き換えるためには使わない。

中断後に排他ロックが残っていたら、まずロック内の PID と残存プロセスを確認する。他の計測が動いていないと確認してから、OS の一時ディレクトリ内の `rokuban-lighthouse-exclusive` を取り除く。
