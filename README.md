# Rokuban

クラウドネイティブに設計された録画サーバー。

録画の実行は mirakc に任せ、Rokuban は予約の同期・取り込み・エンコード・配信を受け持つ。各ロールを別ホスト・複数レプリカに分けて動かせることを、最初から要件にしている。設計の前提は [全体アーキテクチャ](docs/overview.md) を参照。

## 画面

![ホーム。続きから見る 1 本の横にほかの続きから、下にほかの新着が並ぶ](docs/images/readme-home.jpg)

| 番組表 | 録画の再生 |
|---|---|
| ![番組表。ジャンルで色分けし、予約済みの番組に印が付く](docs/images/readme-programs.jpg) | ![録画の再生。同じシリーズのほかの回が横に並ぶ](docs/images/readme-recording.jpg) |

| ライブ視聴 |
|---|
| ![ライブ視聴。局ごとにいま放送中の番組が並ぶ](docs/images/readme-live.jpg) |

| スマホのホーム | スマホの番組表 | スマホの録画の再生 |
|---|---|---|
| ![スマホのホーム。下のタブで画面を切り替える](docs/images/readme-home-mobile.jpg) | ![スマホの番組表。番組を時刻順に並べる](docs/images/readme-programs-mobile.jpg) | ![スマホの録画の再生](docs/images/readme-recording-mobile.jpg) |

画面の局と番組は架空のもので、映像の作品とは関係がない。映像は次の 2 作品の予告編から静止画を切り出し、16:9 に切り抜いて縮小したものである。どちらも [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) で公開されている。

- [Sintel](https://durian.blender.org/): © copyright Blender Foundation | durian.blender.org
- [Big Buck Bunny](https://peach.blender.org/): (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org

## できること

- **CM カット**: 録画ごとに CM 区間を自動で検出し、再生中は CM を自動で飛ばす。シークバーには CM の区間が色で出る。検出の結果は再生しながら確認し、手で直せる。確認した CM を落としたカット版も作れる。
- **録画中番組の先頭から再生**: 録画の完了を待たず、録画中の原本 TS で番組を見始められる。ライブ視聴中は、現在番組の録画を再生できる場合に「最初から」で同じプレイヤーから切り替わる。
- **シリーズ**: 番組タイトルから同じシリーズの回を束ねる。録画の再生画面には同じシリーズのほかの回が並び、予約一覧もシリーズでまとまる。束ね方が合わない番組は分類ルールで直せる
- **続きから見る**: 途中まで見た録画をホームに出し、止めた位置から再生する。再生位置はサーバーに置くので、別の端末でも続きから見られる
- **番組表とルールによる自動予約**: キーワードなどのルールで番組を予約する
- **ライブ視聴**: ブラウザでいま放送中の番組を見られる。
- **スマホ幅の画面**: ホーム・番組表・録画の再生はスマホ幅でも使える
- **EPGStation からの移行**: 録画とルールを取り込める（[移行の手順](docs/runbook/import-epgstation.md)）

## 基本方針

- 録画の実行は mirakc に全面委譲。Rokuban は TS パケットを触らず、オーケストレーションと I/O に徹する
- Go 単一バイナリ。monolithic mode（自宅 1 プロセス）と distributed mode（k8s ロール分割）を最初から設計に組み込む
- 業務状態の正本はアプリケーション DB に置く。ジョブキューと通知は処理を促すヒントであり、asynq を選ぶ構成でも Redis はキューにだけ使う
- 既定は PostgreSQL + River。PostgreSQL + asynq の配置手順は [k8s の確認手順](docs/runbook/k8s.md)、MySQL + asynq は [OCI 向け手順](docs/runbook/mysql.md) を参照。構成の判断と保証範囲は [全体アーキテクチャ](docs/overview.md) と [データ層](docs/data.md) にある
- レベルトリガー・crash-only・冪等を設計原則とする

## 構成図（既定の PostgreSQL / River）

図は既定の PostgreSQL / River 構成で各ロールが使うサービスを示す。Docker Compose では全ロールを 1 プロセスで動かす。起動手順は「使ってみる」を参照。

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

## 使ってみる

既存の mirakc（EPGStation と共有可）に繋いで動かせる。

```sh
cp .env.example .env
$EDITOR .env          # MIRAKC_URL と POSTGRES_PASSWORD は必須
docker compose up -d  # 初回は公式イメージに ffmpeg を積んだ rokuban:full をローカルビルドする
```

`http://localhost:40773` で UI が開く。手順と確認項目は [docs/runbook.md](docs/runbook.md) を参照。

## ドキュメント

### 使う人向け

| ドキュメント | 内容 |
|---|---|
| [config.example.yml](config.example.yml) | 設定項目と例 |
| [docs/operations.md](docs/operations.md) | 運用 |
| [docs/runbook.md](docs/runbook.md) | 導入・移行・運用手順 |

### 開発する人向け

| ドキュメント | 内容 |
|---|---|
| [docs/configuration.md](docs/configuration.md) | 設定の判断 |
| [docs/overview.md](docs/overview.md) | 全体アーキテクチャ |
| [docs/recording.md](docs/recording.md) | 録画エンジン |
| [docs/schema.md](docs/schema.md) | DB スキーマ |
| [docs/data.md](docs/data.md) | データ層 |
| [docs/storage.md](docs/storage.md) | メディアストレージ |
| [docs/api.md](docs/api.md) | API 設計 |
| [docs/frontend.md](docs/frontend.md) | フロントエンド |

大きい文書は索引と分割本文で構成する。節番号・節名は分割前のままなので、コードコメントの「recording.md §3.2」などは索引から該当ファイルを引ける。

## ステータス

保証する配置は PostgreSQL + River を使う構成に限る。既定の Docker Compose と k8s の参照実装がこれに当たる。asynq を使う構成は選べるが、保証しない。開発中なのはハイブリッド / サーバーレス構成、クラウドストレージなど。保証の範囲は [全体アーキテクチャ](docs/overview.md) の「保証する構成と機能の範囲」を、開発の詳細な進捗は GitHub issue を参照。

## ライセンス

Rokuban の独自コードは [MIT License](LICENSE) で提供する。公式バイナリと `web/dist` に含まれる依存ライブラリ・フォントの著作権表示とライセンス全文は [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES) にまとめている。依存元の変更後は `npm run third-party-notices` で更新し、`npm run third-party-notices -- --check` で生成漏れを検査できる。
