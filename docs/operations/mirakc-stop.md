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

### 録画を別の mirakc に引き継ぐ方式は採らない

mirakc を止めるときに録画を守る方式は、録画の無い時間まで待つ方式だけにする。別の mirakc に引き継ぐ方式は、欠けずに録れても録画が 2 本に割れ、Rokuban がそれを 1 本の原本にできないからである。

比べたのは次の 3 つである。

1. 待つ: 上の手順のとおり、録画中のものも近く始まる予約も無い時刻まで止めない
2. 引き継ぐ: 新しい mirakc で同じ番組を録り始めてから、古い mirakc を止める。強制停止なら、待機している mirakc に予約を作るか、同じ mirakc を起こし直して予約を作り直す
3. 独立した録画の置き場: 止まった間の TS を別の録画エンジンや保持バッファから取り戻す

録画中の 90 秒の番組で、30 秒の時点に古い mirakc を止めると、引き継ぎは次のようになった。

| 引き継ぎ方 | 欠けた時間 | 2 本が重なった時間 | 残る record |
|---|---|---|---|
| 計画停止。新しい mirakc で 20 秒から録り、30 秒に SIGTERM | 0 秒 | 約 10 秒（チューナーを 2 本使う） | 0〜29 秒と 19〜90 秒の 2 本 |
| 強制停止。SIGKILL の直後に待機している mirakc へ予約を作る | 0 秒 | 0 秒 | 0〜29 秒と 29〜90 秒の 2 本 |
| 強制停止。SIGKILL の後に起こし直し、残った予約を消して作り直す | 約 1.4 秒 | 0 秒 | 0〜29 秒（recording のまま）と 30〜90 秒の 2 本 |

どの引き継ぎ方でも、1 本で番組の全部を持つ録画はできない。Rokuban は record ごとに取り込むので、2 本を 1 本の原本にはしない。2 本が残ったときにどちらを原本にするかは測っていない。2 本を 1 本につなぐには、TS の時刻で継ぎ目を合わせる必要がある。Rokuban には、その処理も、つないだ結果が正しいかを確かめる手段も無い。

強制停止で欠けなかったのは、止まったのを見てすぐに予約を作ったからである。実運用では、止まったのに気づくまでの時間がそのまま欠ける。待機する mirakc は同じアンテナと同じチューナーの機器を使うので、機器やホストの障害は救えない。

待つ方式は欠けないが、止めるまでに待つ。合成の番組表（3 日、チューナー 4 本）で、10 分おきに止めたいと思ったときの待ち時間を数えた。

| 条件 | 待たずに止められる割合 | 待ち p95 | 待ちの最大 |
|---|---|---|---|
| 通常の 3 日 | 63% | 3 時間 | 13 時間 |
| 特別編成（ゴールデンに集中） | 66% | 4 時間 | 10.5 時間 |

独立した録画の置き場は測っていない。mirakc にも Rokuban にも、止まった間の TS を持つ仕組みが無く、作るのはこの判断の範囲の外である。

未検証: 実機のチューナー、上流のチューナーや接続だけが切れる障害、長い番組では測っていない。待ち時間は合成の番組表で、録画が絶えない運用ではもっと長い。

<details><summary>根拠</summary>

- 引き継ぎの測定: `internal/mirakc/conformance/restart` の `TestRecordingHandover`。古い mirakc と新しい mirakc は別のコンテナで、同じ時刻に同じ内容を流すフィクスチャを使う
- 欠けた時間と重なった時間: 内容の印から、どのファイルにも入らなかった区間と、2 つのファイルに入った区間
- 待ち時間の模擬: `scripts/schedsim` の `DrainReport`（`go run ./scripts/schedsim -mode drain -n 200`）。録画は全枠＋重複排除の方針で録り始めた枠。止めてから起き直すまでを 1 分とした
- 待ち時間の数え方の回帰: `TestDrainWaitWaitsForTheGapBetweenRecordings`

</details>
