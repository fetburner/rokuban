# データ層（索引）

既定構成は PostgreSQL にキュー・通知・排他・検索を集約する。ジョブキューに asynq を選ぶ構成では Redis を使う。

```mermaid
flowchart LR
    app[Rokuban] <-->|キュー: River / SKIP LOCKED| pg[(PostgreSQL)]
    app <-->|通知: LISTEN / NOTIFY| pg
    app <-->|排他: advisory lock| pg
    app <-->|検索: pg_trgm / POSIX ARE| pg
```

本文は `docs/data/` に分割してある。**節番号は分割前のままなので、コードコメントや他 doc の「data.md §6.5」等は、この表で該当ファイルを引ける。**

### 分割先の一覧

データ層の本文は複数のファイルに分かれていて、既存の節の番号は分割前のままである。節からファイルは、次の表で引ける。

| 節 | 内容 | ファイル |
|---|---|---|
| §1 §2 §3 §7 | データベースの選択 / ジョブキュー（定期実行の契機はデプロイ形態に委ねる / 合流と優先度の指定 / River のジョブ一意性の注意 / Postgres 構成で Redis を既定にしない理由）/ LISTEN/NOTIFY と notifier ロール / DB 輻輳時の隔離 | [data/jobs.md](data/jobs.md) |
| §4 §6 | スキーマ設計: desired / observed の分離 / EPG プロジェクション（UI 完全 / ローリングウィンドウ / 非正規化スナップショット / サービスロゴ） | [data/projections.md](data/projections.md) |
| §5 | 検索とルール評価の統一（POSIX ARE / pg_trgm / 全角半角正規化 / 録画検索と rulequery の境界） | [data/search.md](data/search.md) |
| §6.5 | チューナー射影と容量超過の判定（Hall 条件 / twin vertices / 累積和 / 下界に限る原則） | [data/capacity.md](data/capacity.md) |
| §8 | シリーズ同一性（タイトル導出が比較の基準 / 分類ルール → 自動キー / 評価結果はキャッシュで宛先にしない / ハブの起点は録画 id） | [data/series.md](data/series.md) |
| §9 | store 契約の置き場と前提（契約の置き場 / メソッドの単位 / ジョブ投入 / 方言に依存しない前提 / 述語の置き場 / 時刻） | [data/store-contracts.md](data/store-contracts.md) |
| §9 | 利用者操作・録画・同期（視聴状態 / ごみ箱と完全削除 / チューナー・EPG の同期と容量 / 録画の観測 / 録画の検索 / 録画ルールと予約の意図） | [data/store-contracts.md](data/store-contracts.md) |
| §9 | 録画の取得グループ（グループと依存関係 / 読んでいない項目の表し方 / 採らなかった形 / 検索条件が要る JOIN） | [data/recording-groups.md](data/recording-groups.md) |
| §9 | メディア・更新通知・ロックと直列化（メディア読み取りとストレージ観測 / メディア削除 / メディア公開 / TS scan / 更新通知 / ロック後の判断 / 直列化） | [data/store-contracts.md](data/store-contracts.md) |
| §9 | エンコード・正規表現・CM 検出・同期とブレーカー・catalog（エンコード方針と試行 / 正規表現の構文 / CM 検出（局単位の状態） / CM 検出（試行と結果）とチャプター編集 / 分類ルール / schedule 同期と欠測の観測 / ruler パス / サーキットブレーカー / catalog の export / restore） | [data/store-contracts.md](data/store-contracts.md) |

### 読む順の目安

ジョブ・検索・EPG 射影・容量判定・シリーズ・DB 輻輳の話題ごとに、読む節を絞れる。対応は次の表の通りである。

| 触るもの | 読む節 |
|---|---|
| ジョブ・定期実行・NOTIFY | §2 §3（jobs.md。River の一意性オプションの注意もここ） |
| 検索 / ルール評価 / 録画一覧の絞り込み | §5 |
| EPG 射影・スキーマの分離原則 | §4 §6 |
| 容量判定・チューナー射影 | §6.5（前提として §6 の非正規化スナップショット） |
| シリーズ棚・番組ハブ・分類ルール | §8 |
| store 契約・トランザクションの持ち主 | §9 |
| DB 輻輳・プール設定 | §7 と [operations.md](operations.md) §3 |

<details><summary>根拠</summary>

- 一意性オプション: River の `UniqueOpts`

</details>

> 関連ドキュメント: [overview.md](overview.md)（全体アーキテクチャ）/ [schema.md](schema.md)（スキーマ DDL）/ [recording.md](recording.md)（録画エンジン）/ [storage.md](storage.md)（メディアストレージ）/ [operations.md](operations.md)（運用）
