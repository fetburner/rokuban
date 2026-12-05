# 導入・移行・運用手順（索引）

mirakc に繋いだ Rokuban の導入・切り替え、移行作業、障害対応の手順を置く。本文は分割したファイルにあり、やることに対応するファイルだけ開く。

| ファイル | 内容 |
|---|---|
| [runbook/setup.md](runbook/setup.md) | 前提・起動・設定の 2 段構え・録画の保存先・置き場の目印・定期ジョブの周期とヒント |
| [runbook/troubleshooting.md](runbook/troubleshooting.md) | 詰まったとき（症状別） |
| [runbook/shadow.md](runbook/shadow.md) | 予約の正しさ。EPGStation との並走、チューナー競合と二重録画の回避 |
| [runbook/live.md](runbook/live.md) | ライブ視聴。実再生とチューナーの解放の確認（実 mirakc 要）、ブラウザ側配線の確認（`web/e2e/live.mjs`、mirakc 不要）、旧版からの更新 |
| [runbook/nginx.md](runbook/nginx.md) | nginx 前段。TLS・Basic 認証・SSE・SPA・X-Accel-Redirect の実機確認 |
| [runbook/k8s.md](runbook/k8s.md) | k8s。kind で中央 1 式を上げて api に到達 / `/readyz` が DB 断で 503 になることの確認 / ロール分割デプロイの受け入れ判定ハーネス（kind + KEDA） / asynq 構成で Redis を失ったとき・回復の測り直し |
| [runbook/mysql.md](runbook/mysql.md) | MySQL 構成（OCI 向け）の導入。設定、起動の手順、DB ごとの既知の差、撤退の条件 |
| [runbook/managed-postgres.md](runbook/managed-postgres.md) | managed PostgreSQL で `btree_gist` の作成が通るかの確認手順 |
| [runbook/cm-detection.md](runbook/cm-detection.md) | CM ロゴの実機確認。フルイメージ・専用 DB・原本録画を使い、候補採用後の再検出と採用待ちを確かめる |
| [runbook/testing.md](runbook/testing.md) | 開発時のテスト |
| [runbook/lighthouse.md](runbook/lighthouse.md) | 本番 Go と専用 DB を使う Lighthouse 計測 |
| [runbook/cutover.md](runbook/cutover.md) | 視聴・寿命・移行と主運用の切替。出口基準チェックリスト / エンコード・ごみ箱・ブレーカー・rescue 練習の手順 / 二重録画を避ける切替順 / ロールバック |
| [runbook/split-deploy.md](runbook/split-deploy.md) | デプロイの形。`--all` から k8s 参照実装への切替・復帰・出口基準 |
| [runbook/edge-store.md](runbook/edge-store.md) | エッジに置き場を持つ構成の導入。`internal_url` の網の範囲、帯域と転送待ちの上限、転送が終わるまでの原本の所在 |
| [runbook/storage-bucket-move.md](runbook/storage-bucket-move.md) | 置き場名を維持して派生物の S3 bucket を移す手順 |
| [runbook/import-epgstation.md](runbook/import-epgstation.md) | EPGStation からの移行（`rokuban import epgstation`）。ルール取り込みの手順とライブラリ JSON の書き出し方 |

本文は `docs/runbook/` に分割してある。

## 読む順の目安

初めて導入するなら setup.md から読み、詰まったら troubleshooting.md を引く。EPGStation から移るなら cutover.md を入口にし、並走の注意は shadow.md、取り込みのコマンドは import-epgstation.md を引く。nginx・k8s・ライブ視聴は、その構成を使うときだけ開く。testing.md は開発時だけ読む。

予約の正しさは shadow.md、視聴・寿命・移行は cutover.md、デプロイの形は [split-deploy.md](runbook/split-deploy.md) で判断する。k8s へ移るときは split-deploy.md から既存の確認手順を辿る。

CM 検出の実機確認は [runbook/cm-detection.md](runbook/cm-detection.md) を開く。

UI の画面構成とルートは [frontend.md](frontend.md) を参照。
