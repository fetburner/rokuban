# 運用（索引）

運用者向けに、監視・アラート、DB・ストレージ、k8s の運用判断をまとめる。

| 節 | 内容 | ファイル |
|---|---|---|
| §1 | 監視メトリクス: `/metrics` エンドポイント / メトリクスの 2 種類 / 領域ごとの読み方 / 録画品質 / ruler / ingest / encode reconcile / TS scan / reconcile / 開始遅延検出器 / ライブ視聴 / 警告が出ないことは保証ではない / チューナー故障の 1 行 | [operations/monitoring.md](operations/monitoring.md) |
| §1 | ジョブ化されたループの監視（`rokuban enqueue`）: 停止を見分けるメトリクス / 完走時刻の記録 / アラート式の集約と初回パス / CronJob の忘れ / record_sweep の起動契機 | [operations/monitoring-scaled-jobs.md](operations/monitoring-scaled-jobs.md) |
| §1 | FS 置き場間の転送の監視: 転送待ちのゲージ / 背圧 / ログ / 対処 | [operations/monitoring-transfer.md](operations/monitoring-transfer.md) |
| §2 | アラート設計: scrambled / エッジディスク残量 / 大量削除サーキットブレーカー / 開始遅延 | [operations/alerts.md](operations/alerts.md) |
| §2 | 予約の反映と取り込みの収束時間: 実測 / 目標案 / 強制終了で止まる時間 | [operations/convergence.md](operations/convergence.md) |
| §2 | 負荷がかかったときの予約と取り込み: 実測 / 書き換えが続くと予約の評価が進まない / 判断 | [operations/load.md](operations/load.md) |
| §2 | site 間の障害隔離: 共有するキュー / 実測 / ruler の停止が越える | [operations/site-isolation.md](operations/site-isolation.md) |
| §3 | DB 運用: 輻輳時の隔離（プール上限 / statement_timeout）/ セッション依存機構 / autovacuum / datadir と scratch の分離 / バックアップ | [operations/database.md](operations/database.md) |
| §4 | ストレージ運用: 録画バッファのサイジング / アーカイブの速度要件 / disaster recovery（catalog + rescue） | [operations/storage.md](operations/storage.md) |
| §5 | k8s 運用: ロールとキュー購読の関係 / キューの site 修飾と置き場所 / KEDA ScaledJob / CronJob による定期投入 / シングルトンロールのリーダー選出 / マニフェストの配布形式（kustomize） | [operations/k8s.md](operations/k8s.md) |
| §5 | スケーラに渡す値: 件数と推定仕事量の比較 / 背圧 / 見直す条件 | [operations/scaling-metric.md](operations/scaling-metric.md) |
| §5 | streamer のスケール | [operations/k8s-streamer.md](operations/k8s-streamer.md) |
| §5 | k8s のヘルスチェックと障害対応 / asynq 構成の Redis の喪失と切断からの回復 | [operations/k8s-availability.md](operations/k8s-availability.md) |
| §5 | mirakc の停止と録画: 止め方ごとに残るもの / 止める前に録画中の一覧が空になるのを待つ / EPG の保存 / 録画を別の mirakc に引き継ぐ方式は採らない | [operations/mirakc-stop.md](operations/mirakc-stop.md) |

読む順の目安は次の通り。

| やること | 読む節 |
|---|---|
| 監視・アラートを組む | §1 と §2 |
| DB / サーバーレス構成を触る | §3 |
| ディスクのサイジング・復旧 | §4 |
| ロール分割デプロイ・KEDA・streamer / ライブ視聴のスケール | §5（`worker.queues` は [configuration.md](configuration.md) と対で読む） |

本文は `docs/operations/` に分割してある。**節番号は分割前のまま**なので、コードコメントの「operations.md §3」等はこの表で該当ファイルを引ける。

> 関連ドキュメント: [overview.md](overview.md)（全体アーキテクチャ・ロール分類）/ [data.md](data.md)（River・NOTIFY）/ [configuration.md](configuration.md)（設定）/ [storage.md](storage.md)（ストレージ契約）/ [runbook.md](runbook.md)（導入・移行・運用手順）
