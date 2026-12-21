> [operations.md](../operations.md) §5「mirakc の停止と録画」の一部。索引から辿る。

### mirakc の停止と録画

mirakc を止めるのは、録画中のものも近く始まる予約も無いときに限る。mirakc は SIGTERM を受けても録画の終わりを待たず、止まった録画を録り直さないからである。

Rokuban の再デプロイは録画に影響しない（mirakc が録る）。mirakc の Pod やコンテナの入れ替え（compose の `docker compose up -d` によるコンテナの作り直しも同じ）は、録画を切る。この節は mirakc の止め方で、[k8s 運用](k8s.md)「Deployment 併用時: SIGTERM drain + pod-deletion-cost」の Rokuban のロールの drain とは別に、両方が要る。

録画中と開始の前後に mirakc を止めて起こすと、次のようになった。番組は 90 秒で、時刻は予定の開始から測る。

| 止め方 | mirakc の record | Rokuban に残るもの |
|---|---|---|
| 録画中（30 秒）に SIGTERM、すぐ起こす | finished。30 秒で終わり、残りの 60 秒は録らない | finished の原本。番組の 3 分の 1 だけ |
| 録画中（30 秒）に SIGKILL、すぐ起こす | recording のまま終わらない | recording の行。取り込みは 45 秒で打ち切るまで終わらなかった |
| 開始の 25 秒前に SIGTERM、すぐ起こす | 全部録る（EPG を保存する設定のとき） | finished の原本 |
| 開始の 20 秒前から 20 秒後まで止める | 起きた 20 秒から録る（EPG を保存する設定のとき） | finished の原本。頭の 20 秒が欠ける |

SIGTERM で止まるまでは約 2 秒で、終了猶予（`terminationGracePeriodSeconds` や compose の `stop_grace_period`）を延ばしても録画は守れない。

EPG を保存しない設定（`epg.cache-dir` が無い）では、起こし直した直後の EPG が空になる。そのため mirakc は開始前の予約を消し、上の 2 行目と 3 行目の番組は 1 秒も録らなかった。

**止める前に、録画中の一覧が空になるのを待つ。** k8s では preStop で、mirakc の `GET /api/recording/recorders` が空になるまで待つ。`terminationGracePeriodSeconds` は最長の番組より長く取る。compose には preStop が無いので、更新の前に同じ一覧が空になるのを待ってから `up -d` を流す。

開始が止めている間にかかる予約は、頭が欠ける。待つときは、止めてから起き直すまでの時間のうちに始まる予約が無いことも確かめる。`epg.cache-dir` は必ず設定する。

Rokuban 側には、SIGTERM で短くなった finished の録画を見分ける仕組みが無い。状態は finished で、原本として取り込まれる。未解決: 短くなった録画の検出と、recording のまま残った record の回収。

未検証: 実機のチューナー、長い番組、版の違う mirakc では測っていない。mirakc の版を上げたら測り直す。上の preStop の手順そのものも、まだ試していない。

<details><summary>根拠</summary>

- 測定: `internal/mirakc/conformance/restart` の `TestMirakcRestart`。対象は `mirakc 4.0.0-dev.0` 相当の pin
- 止め方: `docker stop -t 30`（SIGTERM）と `docker kill -s KILL`。起こすのは `docker start`
- Rokuban 側の観測: 起き直した mirakc に対して、実バイナリの `record_sweep` を 1 回と `ingest` を 3 回まで回した後の `recordings` と原本
- 予約が消える処理: mirakc の `update_schedules_by_epg_services`（EPG に無いサービスの予約を消す）
- 録画中の一覧: mirakc の `GET /api/recording/recorders`

</details>
