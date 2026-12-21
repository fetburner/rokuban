# 全体アーキテクチャ

Rokuban は、クラウドネイティブに設計された録画サーバー。

## 前提: ロールを分けて動かせること

宅内のチューナーとクラウドに処理を分けるため、ロールを別ホストで動かせるように設計する。複数レプリカで動かせる構造も要件にする。ロールは DB・ジョブキュー・HTTP を介して連携する。プロセス内通信には依存しない。

業務状態の正本は DB に置く。キューと通知は処理を促すヒントであり、その配送状態を業務状態として扱わない。DB とジョブエンジンの選択は [データ層](data.md) §1–3 にまとめる。

api ロールは mirakc とファイルシステムに依存せず、DB と選択したジョブキューを使う（不変条件 1）。常駐ロールのリーダーは DB のロックで選ぶ。ジョブの確保は選んだエンジンに委ね、業務上の正しさをキューの排他だけに依存させない（[データ層](data.md) §2）。

## 基本方針

録画のようにリアルタイムでハードウェアに依存する仕事はエッジの mirakc に委譲し、それ以外はサーバー側で弾力的に処理する。サーバー側に残る仕事は、コントロールプレーン・メディアパイプライン・ライブラリ/UI の 3 つである。Rokuban は TS のストリーム処理を行わない。

mirakc に録画を委譲すると（詳細は [recording.md](recording.md) 参照）、サーバー側に残る仕事は性質の異なる 3 つに分解できる。

1. コントロールプレーン。ルール評価、予約（desired state）の生成、mirakc への宣言的同期を行う。k8s コントローラと同型である
2. メディアパイプライン。録画完了イベントを受けて、取り込み、エンコード、サムネイル、公開へ進む。イベント駆動のジョブ処理である
3. ライブラリ/UI。番組表検索、録画一覧、再生を担う。読み取り中心の Web アプリである

**Rokuban は TS のストリーム処理を行わない。** ストリーム処理は mirakc が、変換は ffmpeg が担う。バックエンドはオーケストレーションと I/O を行う。

補足として、原本のコミット後に、非同期の解析ジョブが読み取り専用の統計（PID 別 continuity counter 不連続 / TEI / scrambling_control）を採る。詳細は [recording.md](recording.md) の ingest パイプラインを参照。

### 保証の境界

設計目的は、リアルタイムで期限のある録画をエッジの mirakc に委譲し、DB を状態の権威とする処理をサーバー側で再試行可能なジョブに分けることである。コードと既存テストでは、ロール分割・定期 reconcile・予約同期の経路を確認しているが、クラウド上の可用性や性能は保証しない。

録画には mirakc への予約同期が必要だが、それだけで録画の成立は保証されない。終了済み番組には新しい予約を作らないため、過ぎた放送は後から回復できない。

運用条件として、ingest には mirakc への接続、録画バッファの保持、書き込み可能なメディアストレージ、DB のロック・コミット経路が必要になる。分散配置では、メディアストレージを共有できることも必要になる（詳細は [ストレージ契約](storage/contract.md) §3–5）。

再起動後に処理を再開できるのは、業務状態が永続化され、選択したキュー、投入元、worker、必要な外部サービスが利用できる場合である。定期投入と reconcile の配置固有の前提は [データ層](data.md) §2 と [運用手順](runbook.md) にまとめる。`--all` ではロール単独の復旧は起きない。

実機で検証していない範囲は、クラウド実機での挙動、長期の分散運用、帯域・容量の妥当性である。これらはこの概要だけでは判定しない。実際の配置では [運用](operations.md) の検証項目と各コンポーネントの既存試験を使う。

<details><summary>根拠</summary>

- ロール分割・定期 reconcile・予約同期の実装: `cmd/rokuban/server.go`、`internal/reconciler`、`internal/worker`
- 終了済み番組の予約を作らない境界: `TestReconciler_EndedProgramNotScheduled`
- 放送中の番組を同期対象に残す境界: `TestReconciler_BroadcastingProgramStillScheduled`

</details>

### 保証する構成と機能の範囲

保証の軸は「条件を決めたら確実に録れ、録れたものを迷わず観られる」ことに置く。宅内チューナーとクラウドを分けられる構造（mirakc への委譲・ロール分割・複数 site）は、差別化として維持する。

保証する配置は次の 2 つで、どちらも PostgreSQL + River を使う。

- 既定の Docker Compose による単一ホストの `--all`（1 プロセスが全ロールを兼ねる）
- k8s の参照実装（`base/` と `site/` を 1 組以上）

asynq を使う構成は、保証する配置に含めない。PostgreSQL + asynq の k8s 配置例には手順と判定用の overlay があるが、保証の対象は上に挙げた配置だけである。OCI 向け MySQL + asynq で CI が確かめるのは MySQL ストアの契約テストまでで、OCI の実機では未検証である。選べる構成と固有条件は [データ層](data.md) と [運用手順](runbook.md) を参照する。ハイブリッド / サーバーレス配置や各ロールの scale-to-zero も保証しない。クラウドストレージでは、派生物を S3 から直接配信する経路を検証する。中継は実験的な経路で、RustFS と実 Chrome で判定する。

機能の範囲は次の通り。エンコードで保証する経路は、原本と視聴用の 1 種である。カット版は、その 1 種が持つ属性として扱い、複数のプロファイルを同時に派生させる組み合わせは保証しない。検証は原本の保全と再生の互換性に集中させる。ライブは機能を増やさず、遅延と安定性に集中する。SRT や WebRTC などの別出力は持たない。外部プレイヤーとの連携は、録画とライブの資源を IPTV の m3u と XMLTV へ投影する形で賄う（未実装）。ブラウザ側のデータ放送、オフライン保存、再生中のキャプチャ、外部動画の取り込みは中核から遠いので、開発を保留する。

**「保証しない」は削除を意味しない。** 保証外の構成を理由に、site の名前空間や api が DB と選択したジョブキューを使う経路を取り除かない。取り除くと、移行の費用だけがかかり、保証する構成の保守費は減らない。

<details><summary>根拠</summary>

- 参照実装のディレクトリ: `deploy/k8s/`（`base/` と `site/`）

</details>

### 互換を約束する面

版をまたいで互換を約束するのは、次の 2 つを両方満たす面だけである。

- 保証する構成がその面を通る
- その面の挙動を CI で継続して検査しているか、実機で確かめている

どちらかを欠く面は実験的として扱い、設定キー・CLI・挙動の形を版の間で変えうる。実機で確かめる前の形を約束すると、確かめた結果で形を直すたびに移行が要る。

数えない検査が 2 つある。CI のマニフェスト検査（manifests ジョブ）は、`kustomize build` で構成を組み `kubeconform` でスキーマを確かめるが、アプリは起動しない。受け入れ判定ハーネス（`deploy/k8s/e2e`）は人が kind 上で手動実行するため、CI の継続検査でも実機確認でもない。

実験的な面は、`config.example.yml` の該当キーのコメントに「実験的」と書いて示す。印の無いキーには、互換を約束すると判定したものと、まだ基準を当てはめていないものが混在する。固有の設定キーを持たない配置には印を付けられない。api のサーバーレス配置は、前節で保証しない構成として名指ししている。

永続資産の行は面の約束と別に扱う。実験的な面が書いた行も、マイグレーションで次の版へ運ぶ。約束しないのは形だけで、録画を失わせる変更は実験的な面でも行わない。

未解決: 印の無い設定キーの多くには、まだ判定基準を当てはめていない。

<details><summary>根拠</summary>

- CI のマニフェスト検査と受け入れ判定ハーネスの実行範囲: `deploy/k8s/check.sh`（ヘッダの「回さないもの」。CI の manifests ジョブが呼ぶ）
- 受け入れ判定ハーネスの手動実行: `deploy/k8s/e2e/README.md` 冒頭

</details>

## 構成図

図は既定の PostgreSQL / River 構成で各ロールが使うサービスを示す。Docker Compose では全ロールを 1 プロセスで動かす。線の無い組み合わせは触らない。lint が判定するのは、api が mirakc・ファイルシステム・ffmpeg に依存しないことと、exec を使えるロールの限定である。

```mermaid
flowchart RL
    user(["ユーザー（ブラウザ）"])
    subgraph official["rokuban（公式イメージ）"]
        watcher
        worker["worker（外部ツールを使わないキュー）"]
        api
        notifier
    end
    subgraph full["rokuban-full（公式イメージ + 外部ツール。セルフビルド）"]
        subgraph streamer["streamer"]
            sff[["ffmpeg / ffprobe"]]
        end
        subgraph fworker["worker（外部ツールを使うキュー）"]
            wff[["ffmpeg / ffprobe"]]
            cm[["chapter_exe / logoframe / join_logo_scp"]]
        end
    end
    mirakc["mirakc（エッジ）"]
    pg[("PostgreSQL（業務 DB / River キュー）")]
    media[("メディアストレージ（分散時は共有）")]
    user -->|"REST / UI 配信（go:embed）"| api
    user -->|"SSE（変更通知）"| notifier
    user -->|"ファイル配信・中継（ライブ・原本 TS・VOD）"| streamer
    api -->|"読み書き・ジョブ投入"| pg
    notifier -->|"LISTEN"| pg
    watcher -->|"録画の観測・ingest 投入"| pg
    watcher -->|"SSE 購読・録画の照会"| mirakc
    worker --> pg
    worker -->|"取り込み・予約同期・EPG"| mirakc
    worker -->|"保存・解析・削除"| media
    streamer -->|"放送・録画中の TS"| mirakc
    streamer -->|"原本・派生物を読む"| media
    streamer --> pg
    fworker -->|"派生物の生成"| media
    fworker --> pg
```

### 線の意味と lint の範囲

矢印は接続を張る向き（リクエストの向き）で、ラベルはその用途を表す。**線の無い組み合わせは触らない。**

lint が判定するのは次の 2 つの境界である。api は mirakc・ファイルシステム・ffmpeg に依存しない（不変条件 1）。ffmpeg などの外部ツールを実行するのは worker・streamer・CM 検出（cmdetect）・エンコード（encode）と、共用の実行補助だけである（不変条件 4）。設定の読み込み部（config）も os/exec を import するが、起動時に LookPath で存在を確かめるだけで、何も実行しない。この点は lint では判定せず、テストで固定している。

lint は import の向きも判定する。cmdetect、ストレージの転送・削除（storagemaint）、サムネイル・シークタイルの生成（thumbnail）は worker だけが import できる。encode は worker と起動時に検査する cmd/rokuban だけが import できる。取り込み（ingest）は worker と起動時に置き場を検査する cmd/rokuban だけが import できる。共用の実行補助は worker・cmdetect・thumbnail・encode・streamer だけが import できる。それ以外の線は lint では判定していない。

<details><summary>根拠</summary>

- 境界を判定する lint の設定: `.golangci.yml`（depguard）
- ファイルシステムへの依存を禁じる対象: `internal/mediapath`
- 外部ツールを実行するパッケージ: worker・streamer・cmdetect・encode・mediaexec
- `os/exec` を import するが LookPath しか使わないパッケージ: `internal/config`（実行はしない。exec-role の許可リストに入っている）

</details>

### 外部ツールの置き場所

外部ツールは、それを exec するロールの箱の中に描いてある。rokuban-full は公式イメージに ffmpeg と CM 検出のツールを足したもので、どちらのイメージも同じ単一バイナリで、ロールは起動時に選ぶ。

rokuban-full はユーザーがセルフビルドする（後述の「イメージ戦略と配布物」）。ロールは起動時の `--roles` で選ぶ。

k8s では、どのキューがどちらのイメージを使うかをマニフェストのイメージ指定が決める。外部ツールを要するキューの ScaledJob だけが rokuban-full を指すことは、テストが判定する。Docker Compose の monolithic mode（`--all`）は、全ロールを rokuban-full の 1 プロセスで動かす。

<details><summary>根拠</summary>

- rokuban-full のビルド: `Dockerfile.full`
- k8s のイメージ指定: `deploy/k8s/` のマニフェストの `image:`
- ScaledJob だけが rokuban-full を指すことの判定: `deploy/k8s/workloads_test.go`

</details>

### アプリケーション DB の範囲

DB とジョブエンジンの選択肢は [データ層](data.md) §1–3 を参照する。MySQL と k8s asynq の導入手順は [MySQL 構成](runbook/mysql.md) と [k8s](runbook/k8s.md) にある。mirakc の予約・録画バッファと Rokuban のメディアストレージも永続データで、保存契約は [ストレージ契約](storage/contract.md) §3–5 にまとめる。

nginx は構成図上の「箱」に描かない。推奨デプロイパターンの一部として位置づける（後述）。

## 単一バイナリ、ロールで分割

単一バイナリを、全ロール 1 プロセスの monolithic mode と、ロールごとに分ける distributed mode の両方で最初から動かす。単一レプリカ、水平スケール、scale-to-zero は別の配置条件であり、どちらのプロセス形を選んでも自動で保証されるわけではない。

ユーザーの大半は、ミニ PC や自宅サーバー 1 台で動かす。マイクロサービス前提の設計は、その層を切り捨てる。そこで、Loki / Tempo と同じ monolithic mode / distributed mode を最初から設計に入れる。

2 つの形は次の通り。

- `rokuban server --all`: 全ロールを 1 プロセスで動かす。既定の Docker Compose はこの形を使う。
- k8s の参照実装では、ロールを Deployment / Job に分ける。分割の構成と配置条件は [運用](operations.md) を参照。

単一レプリカ、水平スケール、scale-to-zero はそれぞれ別の配置判断である。長寿命接続を持つロールは常駐が必要だが、ソケットの有無だけでスケール可否は決まらない。DB、キュー、worker、メディアへの接続と回復経路を含む配置条件は [運用](operations.md) と [データ層](data.md) §2 にまとめる。

### ロール分類の基準: ソケットを持ち続けるか

**ロールはプロセスの形を表し、判定はソケットを持ち続ける必要があるかの 1 つだけである。** キュー駆動の仕事はすべて worker ロールで、周期実行はロールの根拠にならない。SSE を扱うことはロールの根拠になる。

どの仕事をするかは、ロールの軸に採らない。

```mermaid
flowchart TD
    q{"ソケットを持ち続けるか"}
    q -->|"listen し続ける"| srv["サーバー: api / notifier / streamer"]
    q -->|"connect し続ける（外向き）"| cli["サーバー（外向き）: watcher（mirakc の SSE）<br/>長寿命接続を持つ"]
    q -->|"持たない"| job["ジョブ: worker<br/>有限の仕事を処理"]
```

この基準は後から書かれた。初版は分類の軸を「どの仕事をするか」に取り、ruler / reconciler / watcher をシングルトンロールとして並べていた。基準を明文化した結果、ruler / reconciler / record_sweep は worker のジョブになり、`/api/events` は notifier に分かれた。形を先に固定して判定基準を後から書いた代償である（不変条件 11。[invariants.md](invariants.md) §11）。

ソケットの寿命はプロセスが常駐すべきかを決めるが、スケール条件までは決めない。仕事が始まってから終わる worker でも、キューの消費・回収・依存サービスの条件が揃わなければ安全に停止できない。

コード上はただの modular monolith で、IPC は最初から作らない。ロールは後からでもネットワーク越しに分けられる。ロールの詳細と分散デプロイ時の構成は [operations.md](operations.md) を参照。

<details><summary>根拠</summary>

- 初版でシングルトンロールとして並べていたもの: `ruler` / `reconciler` / `watcher`
- worker のジョブになったもの: `ruler`、`reconciler` の同期パス
- notifier に分かれた SSE のパス: `/api/events`

</details>

#### 基準の帰結

キュー駆動の有限な仕事は worker に集まり、周期実行はロールの根拠にならない。投入元、ジョブの回収、再試行を担うプロセスは、選んだキューエンジンと配置によって異なる（[データ層](data.md) §2）。

notifier と watcher は相手と接続方向が異なるため別ロールに置く。notifier はブラウザへ SSE を送信し、watcher は mirakc の SSE を購読する（[API 設計](api.md) の SSE 節）。

## 設計原則

設計原則はレベルトリガーと冪等性である。再起動後に回復できる範囲は、永続状態と選択したジョブキュー、投入元、worker、依存サービスが動いていることを前提とする。

### レベルトリガー

各ループは「現在の desired と observed の差分を消す」。イベントは高速化のヒントであり、定期 reconcile の投入と実行が続いている場合に限り、取りこぼしから収束する（投入経路は [データ層](data.md) §2 を参照）。

### crash-only

プロセス停止後に worker job を再開するには、選択したキューからの再配送か、reconcile による再投入が必要である。業務状態の永続化と、必要なキュー・投入元・worker・外部サービスの稼働も前提になる（回収条件は [データ層](data.md) §2）。ライブの中継は 1 リクエストで閉じるので、プロセスが落ちた後はクライアントが要求し直す。

### 冪等

ジョブは at-least-once 実行を前提に冪等に書く（[データ層](data.md) §2）。

## HTTP 配信層と nginx

nginx は必須コンポーネントにしない。ただし、前段に置ける設計を HTTP 層の要件として最初から織り込む。

全ロールを 1 プロセスで動かす `--all` では、nginx なしでも全機能が動く。この自己完結性は維持する。

そのうえで、リバースプロキシ・フレンドリー性（`X-Forwarded-Host` 解釈（opt-in）、ルート相対パス徹底、WebSocket 不使用）と X-Accel-Redirect オプションを要件にする。

用途別の判断、リバースプロキシ要件一覧、nginx リファレンス構成は [api.md](api.md) を参照。

## 認証

**Rokuban はアプリ内に認証・認可機構を一切持たない。** 日本の著作権法上、放送の録画が適法なのは私的使用（30 条）の範囲内であり、Rokuban は構造的に単一世帯用アプリである。

ユーザーアカウント・マルチテナント・共有リンクは、将来も含めてスコープ外である。認証が必要な構成ではリバースプロキシに委譲する。アプリ内に残る唯一のセキュリティ要件は、DNS rebinding 対策の Host ヘッダー検証だけである。

法的根拠と帰結の詳細は [api.md](api.md) を参照。

## イメージ戦略と配布物

公式配布物は、ffmpeg を含まないコンテナイメージと素のバイナリの 2 つだけで、ffmpeg 入りのイメージはユーザーが同梱の Dockerfile でセルフビルドする。ffmpeg の exec は worker と streamer ロールに限る。

自分のためのビルドは再配布ではないので、GPL の遵守事務も特許プールの問題も生じない。

メンテナ自身の ffmpeg 入りイメージは、CI が private パッケージへ push する。本人しか pull できないので、これも自分のためのビルドに留まる。**このパッケージを public にしてはならない。** 公開すれば ffmpeg 同梱の再配布になる。GHCR は一度 public にしたパッケージを private に戻せないので、誤って公開したら削除するしかない。

<details><summary>根拠</summary>

- ユーザーが自分用にビルドするファイル: `Dockerfile.full`
- 公式イメージとの同時ビルド: `docker-bake.hcl` の `full` ターゲット
- push 先とその条件: `.github/workflows/publish-sha.yml`
- public から private に戻せないこと: GitHub Docs「Configuring a package's access control and visibility」

</details>

### ベースイメージ

**ベースイメージを distroless/static に置き換えると、そのまま Docker Compose の healthcheck が動かなくなる。** 攻撃面を縮めたいという動機は正しい。だがそれは、healthcheck を別の手段に作り替える判断と一緒でなければ成立しない（Go 側に自己チェック用のサブコマンドを持たせる等）。イメージだけ差し替えるのは変更にならない。

ベースイメージは Debian の slim 版に、証明書と HTTP クライアントを足したものである。実行ユーザーは非特権ユーザーにする。同梱する HTTP クライアントは `curl` 1 つだけで、healthcheck が HTTP を叩く手段を必要とするためである。

<details><summary>根拠</summary>

- ベースイメージ: `debian:trixie-slim` と `ca-certificates` と `curl`（`Dockerfile`）
- 実行ユーザー: `nobody`
- healthcheck が `curl` を使う箇所: `docker-compose.yml` の `curl -sf .../healthz`

</details>

### ライセンス表示と notice

第三者ライセンスの notice は、公式イメージ内だけで確認でき、lockfile に基づく Web 依存と実ビルド依存から生成する。本番依存の追加・更新や、notice からの項目の除外があると、CI の検査が失敗する。

公式イメージには、本体のライセンスと notice を置く。

notice には、Go バイナリの実ビルド依存、Go 標準ライブラリ、Web の画面に組み込む本番 Web 依存、および Web 依存の WASM に組み込まれた Rust crate のソース・著作権表示・ライセンス全文を含める。Debian ベースイメージと apt パッケージのライセンス情報は Debian 側の配布物に任せ、ここでは重複させない。

notice は `npm run third-party-notices` で生成する。生成器は追加のランタイム依存を持たず、CI のジョブが検査モードで実行する。

<details><summary>根拠</summary>

- 置き場所: `/usr/share/doc/rokuban/LICENSE` と `/usr/share/doc/rokuban/THIRD_PARTY_NOTICES`
- 組み込む Web 依存: `web/dist`
- 実ビルド依存の取得: `go list -deps ./cmd/rokuban`
- WASM の Rust crate とライセンス一覧: 固定 commit から `cargo tree` で生成（詳細は [vendor README](../web/vendor/mpeg2toh264/README.md)）
- 検査の実行: `generated-diff` ジョブの `--check`

</details>

### ffmpeg の exec の境界

この判断を支える規律として、ffmpeg / ffprobe の exec は worker と streamer ロールに閉じ込める。api ロールが ffmpeg を要求したとたんに、公式イメージだけで動く構成（サーバーレス api を含む）が成り立たなくなる。どのロールが ffmpeg を要求するかが、そのまま配布物の境界になっている。

### Go のビルド層の入力

Go のビルド層には本番バイナリのビルド入力だけを取り込む。docs やテストだけの変更で Go のビルドをやり直さないためである。Go のビルド層のステージは、backend の FROM の鎖に含まれるステージと、FROM の鎖がそのどれかを通る名前付きステージである。

Dockerfile の backend-src ステージは、リポジトリ全体ではなく本番コードのディレクトリと Web の埋め込みを宣言するファイルだけをコピーする。その中にあるテスト・テスト専用パッケージ・コード生成の入力は `.dockerignore` で外す。go:embed のパターンは一部のファイルが欠けてもコンパイルが通るので、外し過ぎると SQL マイグレーションの欠けたイメージができる。そこで、取り込むファイルの集合が本番バイナリのビルド入力と一致することを、テストで検査する。

<details><summary>根拠</summary>

- コピーの範囲: `Dockerfile` の backend-src ステージ（backend ステージと依存の一覧を作るステージがこれを継ぐ）
- 外す対象: `.dockerignore`
- 一致の検査: `scripts/dockercontext` の `TestBackendContextMatchesBuildInputs`（対象は Go のビルド層の全ステージ）
- ビルド入力の数え方: linux/amd64 と linux/arm64 の `go list -deps ./cmd/rokuban`

</details>

### Go の依存のコンパイル結果

Go の依存（標準ライブラリと外部モジュール）のコンパイル結果は、Dockerfile の通常の layer に置き、gha の layer キャッシュから runner をまたいで再利用する。依存が変わらないソースの変更では、依存をコンパイルし直さない。

cache mount に置くと `--cache-to` に書き出されないので、新しい runner では空から始まり、ソースを 1 行変えただけでも依存まで全部コンパイルし直す。

依存の layer はベースイメージ（Go の版）・gobase の設定（CGO_ENABLED と GOARCH）・go.mod・go.sum・並べ替えた依存パッケージの一覧・arch だけを入力にする。一覧はビルド入力から arch ごとに作るので、依存パッケージの集合が変わらない変更なら同じ layer を再利用する。本体のパッケージは毎回コンパイルし、依存の layer には入れない。そのため、ソースや埋め込みファイルを変えたときに古いコンパイル結果は使われない。

CGO_ENABLED と GOARCH は gobase の ENV に 1 か所で置き、依存の段と本体の段が同じ値を継ぐ。コンパイルに効く設定（-trimpath など）を本体の段だけに足すと、依存の layer はキャッシュに当たっても中のコンパイル結果が使われず、依存を全部コンパイルし直す。ビルドは通るので気付きにくい。

cache mount の中身を actions/cache で出し入れする案（buildkit-cache-dance）は採らない。本体のパッケージまで再利用できるが、注入・取り出し・保存に、短縮した時間とほぼ同じだけかかる。

依存の layer の入力が変わった最初のビルドは、依存の layer を作る分だけ遅くなる。gha への書き出しは、main への push の publish とタグの release だけが行う。CI の docker ジョブは読むだけにする。PR と main 以外のブランチは書き出さない。そのため go.sum を変える PR（Dependabot など）は、main に入るまで push のたびに依存の layer を作り直す。依存の layer は arch ごとに gzip 後でおよそ 90 MiB あり、入力が変わるたびに書き出す経路では新しい layer として gha に書かれる。古い layer は gha の追い出しで消える。

手元で `docker buildx bake` を回すときも、ソースを変えるたびに本体のパッケージをすべてコンパイルし直す。本体のコンパイル結果は bind への書き込みとして捨てられ、次のビルドに残らないためである。

書き出す側を publish と release に寄せたのは、同じ scope の manifest が後から書いた側だけ残るため。CI の docker ジョブが bake するのは amd64 だけになる。CI も書いていたころは、その直後に始まった publish が arm64 の依存の layer と apt を作り直していた（2026-12-16〜17 の main 18 本中 2 本）。

<details><summary>根拠</summary>

- 段の構成: `Dockerfile` の backend-deplist・backend-deps・backend ステージ
- 依存の layer の大きさ（2026-12-04、手元の Colima・aarch64、backend-deps の GOCACHE を書き出して計測）: 展開後 amd64 526 MiB・arm64 524 MiB。gzip 後 amd64 90 MiB・arm64 86 MiB
- -trimpath の再コンパイル（2026-12-04、手元の Go 1.27.1、linux/amd64、空の GOCACHE）: 対照は依存 0 件、-trimpath 付きは依存 577 件（一覧は 578 件）
- cache mount が `--cache-to` に含まれないこと: Dockerfile reference の `RUN --mount=type=cache` の注記
- bind への書き込みが捨てられること: Dockerfile reference の `RUN --mount=type=bind` の `rw`
- Go のキャッシュが入力の違いを見分けること: `go help cache`
- 同じ scope に書くと前のキャッシュが上書きされること: Docker docs の GitHub Actions cache の Scope 節
- 実測（2026-12、ubuntu-latest、Go のソースを 1 か所変えた 2 回）: CI の docker ジョブ 202〜216 秒 → 173〜175 秒、publish 201〜227 秒 → 119〜152 秒。version だけを変えた publish は 184 秒 → 103 秒。依存の layer を初めて作る run は CI 200 秒 → 248 秒、publish 213 秒 → 264 秒
- buildkit-cache-dance の注入・取り出し・保存（同じ計測）: CI で 59〜60 秒、publish で 91〜96 秒。Go のビルドの短縮は CI で 48 秒、publish で 95〜98 秒
- 依存の layer の入力が変わった頻度: main の直近 80 コミットのうち 5 回

</details>

### ffmpeg 入りイメージの層の順

ffmpeg 入りイメージは、ffmpeg・VA-API ドライバ・JLS の層を先に積み、rokuban のバイナリと同梱の文書を最後に載せる。rokuban のバイナリは Go や Web を変えるたびに変わる。その上に apt の層を積むと、毎回 ffmpeg を入れ直し、イメージの書き出しもやり直すことになるためである。

`Dockerfile.full` は `BASE` からバイナリと文書だけを写し、土台の Debian は自分で積む。そのぶん、Dockerfile の最終段が持つもの（バイナリ・文書・`/mnt/media`・USER・EXPOSE・ENTRYPOINT）を書き写している。両者の食い違いはテストで落とす。

代わりに、apt の層は `debian:trixie-slim` が新しくなるまでキャッシュから使い回す。前の形では main に push するたびに apt を入れ直していたので、ffmpeg・curl・ca-certificates の更新はすぐ入っていた。今は Debian の公式イメージの更新と一緒に入る。curl と ca-certificates は、公式イメージでも前から同じ扱いである。セルフビルドで更新を取り込む手順は、`Dockerfile.full` の冒頭に書いた。

<details><summary>根拠</summary>

- 段の構成: `Dockerfile.full` の runtime ステージと最終段
- 食い違いの検査: `scripts/dockercontext` の `TestFullImageFinalStageMatchesImage`
- 実測（2026-12-21、ubuntu-latest、同じ runner で新旧を交互に 3 回ずつ）: 一度組んだ後に version だけを変えて組み直すと、前の形は 51〜54 秒、今の形は 18〜20 秒だった。gha のキャッシュは使わず、runner の中のキャッシュだけで比べた

</details>

## サーバーレスデプロイとハイブリッド構成

api は mirakc に問い合わせず、ファイルシステムにも依存しない。API ロールの scale-to-zero は、アプリケーション DB と選択したジョブキューに接続でき、別の worker が予約同期と定期 reconcile を続ける場合に検討できる配置である。これは設計上の可能性で、動作保証ではない。

<details><summary>根拠</summary>

- 同期を担う: `reconciler`

</details>

### SSE の置き場所

SSE の配信先は notifier ロールである。notifier は長寿命接続を持ち、mirakc に接続せず、選択した DB の通知経路を使う（[API 設計](api.md)、[データ層](data.md) §3）。

### ハイブリッド構成の配置例

クラウドに PostgreSQL + River・api・notifier・CDN、自宅に mirakc と watcher / worker / streamer を置く設計例である。配置条件は設計として残すが、構成ごとの動作は保証しない。

```
[クラウド]  PostgreSQL / River + api + notifier (常駐) + CDN/Access
[自宅]      mirakc + watcher/worker/streamer (full) — 外向き接続で DB を見る
```

worker の配置は mirakc、アーカイブ、DB、キューの到達性で決まる。キューごとの配置条件と運用手順は [運用](operations.md) と [データ層](data.md) §2 を参照する。

この PostgreSQL 構成で必要になる接続プーラーの条件は、[DB 運用](operations/database.md) の「transaction pooling」を参照する。

### 自宅サーバーが落ちたとき

PostgreSQL + River とクラウド側 api が利用できる状態で自宅サーバーが落ちた場合の経路を、コードから確認できる範囲で示す。実機では未検証。

- 番組表・録画一覧の閲覧: 続く。番組表・録画一覧の REST はクラウド側 api が PostgreSQL から読む。
- 録画（mirakc に同期済みの予約）: 自宅サーバーとともに mirakc も停止するなら止まる。mirakc が独立して稼働を続ける場合は、同期済みの予約で録画する。
- ingest: 自宅側の mirakc と録画バッファに到達できないため、新たな ingest は進まない。
- 宅内視聴（録画・ライブ）: 止まる。録画もライブも配る streamer が自宅にあり、ライブの元になる mirakc も自宅にある。
- 予約操作: API が利用できれば、予約・ルールの業務状態は PostgreSQL に保存される。mirakc への同期には自宅側の worker が必要で、稼働後に River の投入・reconcile 経路が進む。

### 自宅からクラウドへの回線が切れたとき

自宅側（mirakc・各ロール・宅内 LAN）もクラウド側も動いていて、その間の回線だけが切れた場合を考える。配置例のとおり PostgreSQL と River、API がクラウドにある前提の推定で、回線断時の実機動作は未検証。

- 番組表・録画一覧の閲覧: 止まる。宅内ブラウザがクラウド側 api に届かず、サービス一覧も閲覧できない。
- 録画（mirakc に同期済みの予約）: mirakc が動き続ければ、その予約に基づく録画は続く。回線断中は新しい予約変更を同期できない。
- ingest: 新しいジョブの開始と PostgreSQL へのコミットは止まる。ingest には River のキュー、DB、mirakc への接続が必要である。すでに転送中の試行が DB 接続なしでどこまで進むかは未検証。回線断中の録画の滞留を測る方法は [ストレージ運用](operations/storage.md) の「滞留の型と見るメトリクス」を参照。
- 宅内視聴（録画・ライブ）: 新しい視聴は始められない。宅内ブラウザはクラウド側 api が配る UI と一覧 REST に届かない。原本 TS の配信は streamer も DB を参照する。再生中のセッションが続くかは未検証。
- 予約操作: 止まる。クラウド側 api への到達と DB の書き込みが必要になる。

## mirakc への依存の受容

mirakc への依存は受容する。エンジン抽象化も EDCB ドライバも作らない。賭け金が見た目より小さいので、この判断で足りる。

### 決定: 受容する

mirakc は単一メンテナ OSS であり、スキーマ自体を mirakc の形（programId / RecordingOptions / tags）に合わせている。そのため「継ぎ目は reconciler/watcher に局所化」という保険は、言うほど厚くない。それでも受容できるのは、賭け金が見た目より小さいためである。

### 影響範囲は限られる（意図せず得ている保証）

mirakc の形をしているのは、短命な導出状態だけで、ライブラリと履歴は無傷で持ち越せる。番組 ID は放送規格の識別子から合成されるので、エンジンを載せ替えても再合成できる。

エンジンを載せ替えるときに書き直すのは、reconciler / watcher / ingest の取得部と予約まわりのスキーマだけである。

| 分類 | 内容 |
|---|---|
| mirakc 非依存（永続・本当の資産） | ルール / 録画履歴 / media_assets / ドロップ統計 / tombstone / overrides |
| mirakc の形（短命・導出） | reservations の base / schedule_sync |
| 外部識別子（長寿命の契約） | 番組 ID |

ルール・録画履歴・media_assets・ドロップ統計・tombstone・overrides は、ライブラリの全部にあたる永続の資産である。reservations の base はルールから毎回再計算され、schedule_sync は observed としてエンジンから再同期される。

番組 ID の `programId` は、`(site, programId)` が API のパスとクライアントのクエリキー階層に入り、資源同定そのものになった。影響範囲としては、短命・導出の行より一段重い。クライアントのブックマークとキャッシュキーという、DB のマイグレーションより差し替えコストが高い場所に染み出しているためである。

desired / observed の分離とレベルトリガーの結果として、エンジンを載せ替えても、ライブラリと履歴は無傷で持ち越せる。

<details><summary>根拠</summary>

- 番組 ID と資源同定: `programId`、`(site, programId)`、`docs/schema/principles.md` §1-5

</details>

#### 番組 ID の依存の重さ

番組 ID への依存は、API 契約への浸透の見た目ほど高くつかない。ID は放送規格の値から合成されるので、エンジンを載せ替えても再合成できる。

`programId` は mirakc 固有の連番 ID ではない。NID（ネットワーク識別）/SID（サービス識別）/EID（イベント識別）という、ARIB（地上波・BS/CS 放送の標準規格）由来の値から合成される（Mirakurun 互換の合成規則）。エンジンを載せ替えても、放送波そのものの NID/SID/EID は変わらない。新エンジンの上に同じ合成規則（または新エンジンが提供する同値の識別子）を被せれば、`programId` を再合成できる。

したがって、この依存は mirakc というプロセスの内部 ID には縛られていない。縛られているのは、ARIB という止まらない外部標準である。実際の載せ替えコストは、表の見た目（API 契約への浸透）ほど高くない。

### 保険（すべて安価）

保険は 3 つあり、どれも安価である。移行判断のトリガーは設置済みで、mirakc 固有の概念は永続テーブルに漏らさず、最終手段として pin & fork が成立する。

第 1 に、移行判断のトリガーは設置済みである。recording.failed 理由別集計 / record-broken / ドロップ統計 / 開始遅延検出器 / scrambled カウンタがあり、「品質問題が実測されたら再検討」の観測基盤は既存決定で完了している。詳細は [recording.md](recording.md) の録画品質実測の節を参照。

第 2 に、mirakc 固有の概念を永続テーブルに漏らさない規律を置く。rules / media_assets / 履歴に mirakc 固有フィールドを持ち込まないことを明文化し、影響範囲が限られることを維持する。

第 3 に、pin & fork が現実的な最終手段である。mirakc は Apache-2.0 で、放送 TS フォーマットとチューナードライバは変化が極めて遅いドメインなので、上流が止まっても「動いているバージョンに固定して数年運用」が成立する。

「マージンなし・PSI/SI 追従にユーザー側の回避ノブがない」点は残る。これは mirakc の設計思想への同意そのものであり、ノブを足すことは思想と矛盾する。品質メトリクスが問題を示したときに初めて再検討する。

## 関連ドキュメント

この文書から辿る先は、録画・データ・ストレージ・API・フロントエンド・設定・運用の各設計文書である。

- [recording.md](recording.md): 録画エンジン。mirakc への委譲と予約同期
- [data.md](data.md): データ層。DB・ジョブエンジン・通知の選択と契約
- [storage.md](storage.md): メディアストレージ。ファイルシステム契約
- [api.md](api.md): API 設計
- [frontend.md](frontend.md): フロントエンド
- [configuration.md](configuration.md): 設定
- [operations.md](operations.md): 運用・デプロイ
