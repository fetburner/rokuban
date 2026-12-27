> [operations.md](../operations.md) §2「アラート設計」の一部。索引から辿る。

# 片方の site の障害がもう片方に及ぶか

mirakc の切断や無応答、取り込みの滞留、強制終了、ruler の評価の停止は、どれももう片方の site の予約と取り込みを遅らせなかった。

## 共有するものと分かれるもの

mirakc に触る仕事のキューは site ごとに分かれ、ruler のキューと DB は共有する。

| 仕事 | キュー | 並列数 |
|---|---|---|
| 取り込み、予約の反映、record の突き合わせ、EPG の同期 | site ごと | それぞれの指定どおり |
| ruler の評価 | 全 site で 1 本 | 1 プロセスあたり、設定にある site の数（同じ site は 1 つずつ） |

DB とプロセスが止まる故障は全 site に及ぶので、site 局所の障害には数えない。その場合の時間は[収束時間の実測](convergence.md)にある。

## 実測

条件は[収束時間の実測](convergence.md#実測)と同じで、2 つの site を 1 プロセスで持つ。健全側で予約と録画の終了を起こし、もう片方を故障させたまま測る。秒は健全側の値である。

| 故障させた側の状況 | 予約が mirakc に届くまで（最大） | 予約の確定（中央値 / 最大） | 取り込み（最大） | 件数 |
|---|---|---|---|---|
| 故障なし | 0.2 | 15 / 28 | 0.7 | 10 |
| mirakc が接続を拒否 | 0.2 | 15 / 29 | 0.7 | 10 |
| mirakc が無応答 | 0.2 | 20 / 27 | 0.7 | 10 |
| 録画の転送が止まり 20 件が滞留 | 0.2 | 15 / 24 | 0.7 | 10 |
| 意図を書き換え続ける（毎秒 1,000 件以上） | 0.2 | 12 / 27 | 0.7 | 10 |
| `reconcile_pass` の実行中に SIGKILL | 0.1 | 20 / 29 | 0.8 | 5 |
| ruler の評価が DB の行ロックで停止 | 0.2 | 19 / 25 | 0.8 | 3 |

故障させた側の mirakc が切れたまま再起動しても、健全側の予約は起動から 3.5 秒以内に確定した。`reconcile_pass` の実行中に SIGKILL しても、故障させた側の予約は約 20 秒で確定した。

故障させた側は、復旧から 60 秒以内に予約も取り込みも追いついた。

意図を書き換え続ける間も、書き換えられる側の ruler の評価は 5 分余りで 491 回確定し、失敗は無かった（[書き換えが続いても予約の評価は進む](load.md#書き換えが続いても予約の評価は進む)）。5 分余りの終わりに ruler のキューで待っていた行は 2 件だった（[もう一度評価するジョブ](../recording/ruler.md#もう一度評価するジョブ)）。

<details><summary>根拠</summary>

- 故障なしと切断: `TestProbeIsolationBaseline` / `TestProbeIsolationPeerRefused` / `TestProbeIsolationPeerHang`
- 滞留と書き換え: `TestProbeIsolationPeerBacklog` / `TestProbeIsolationPeerChurn`
- 再起動と強制終了: `TestProbeIsolationRestartPeerDown` / `TestProbeIsolationPeerKilledPass`
- ruler の停止: `TestProbeIsolationPeerRulerStall`

</details>

## ruler の停止は site を越えない

ruler の評価は、同じ site を同時に 1 つだけ走らせ、並列数を site の数にする。止まった site が使う枠は 1 つで済み、別の site には必ず枠が残る。

評価中の site の行をもう 1 件引いた worker は、評価せずに枠を返す。行は 1 秒の snooze の後にもう一度配り、投入から 10 秒を過ぎた行は投入し直して 1 つにまとめる（[もう一度評価するジョブ](../recording/ruler.md#もう一度評価するジョブ)）。止まっている間に投入が続いても、行は数件より増えない。

パスの終わりの[番組終了後の GC](../recording/ruler.md#番組終了後の-gc)は、評価した site の番組だけを消す。止まったパスは自分の site の番組の行ロックを持つので、全 site を消すと、健全な site の GC がそのロックを待つ。GC で全 site を消す形では、止めた site に保持猶予を過ぎた番組があると、健全側の予約が mirakc に届くまで最大 25 秒かかった（6 件）。

測定では、行ロックで 1 つの site の評価を止めた。値は、健全側の予約が mirakc に届くまでの秒で、各 3 件の全試行である。連投では、6 秒おきに 3 件を続けて投入し、最後の投入の直後に予約を起こした。

| 止めた側の投入 | `db.api_statement_timeout` | 並列数 1 | いまの形 |
|---|---|---|---|
| 1 件 | 既定（30 秒） | 最大 30 | 0.2 / 0.2 / 0.1 |
| 1 件 | 10 分 | 90 | 0.0 / 0.1 / 0.1 |
| 連投 | 既定（30 秒） | 72 / 72 / 72 | 0.3 / 0.3 / 0.2 |
| 連投 | 10 分 | 72 / 72 / 72 | 0.2 / 0.3 / 0.2 |
| 1 件、保持猶予を過ぎた番組あり | 既定（30 秒） | 測っていない | 0.1 / 0.1 / 0.1 |
| 1 件、保持猶予を過ぎた番組あり | 10 分 | 測っていない | 0.1 / 0.1 / 0.1 |

並列数を増やすだけの形は採らない。止まった側の行が複数あると、増やした枠も埋まる。

ruler のキューを site ごとに分ける形も採らない。ruler は DB だけを触り、site に束縛しない中央の worker が全 site を引く。分けると、site を足すたびに中央の購読と k8s の ScaledJob も足すことになる。

代償の 1 つは、評価中の site に届いた次のヒントの評価が遅れることである。そのジョブは snooze を繰り返すので、いまの評価が終わってから、次に配られるまで待つ。この待ちの上限はコードからの計算で、測った値ではない。River では約 2 秒で、snooze の 1 秒と取得周期の既定 1 秒を足した値である。asynq では約 4 秒である。snooze の 1 秒に `retryDelay` が 1 秒を足す。さらに、期限の来たタスクを戻す周期と、空のキューを見る間隔の既定が 1 秒ずつある。site が 1 つの構成では並列数が 1 のままなので、変わらない。

もう 1 つは、設定から外した site の終了済みの番組が、設定に戻すまで残ることである。その site は評価しないので、GC も走らない。

k8s の base では、止まった site の行が ruler の ScaledJob の枠を占有しうる。別の site の行は notifier の常駐 worker が引くので、待たされないと考えられる。これは測っていない。

<details><summary>根拠</summary>

- 並列数: `workerQueueSpecs`（`cmd/rokuban/workerspec.go`）、`TestNewWorkerSpec_Queues` / `TestNewWorkerSpec_NoSites`
- 同じ site を 1 つに絞る: `ruler.PassWorker` の `running`、`TestPassWorker_StalledSiteHoldsOneSlot`
- GC を site に絞る: `PruneEndedSnapshots`、`TestPassWorker_GCDoesNotWaitForStalledSite`
- snooze の長さ: `rerunDelay`（`internal/ruler/worker.go`）
- asynq の足し分と周期: `retryDelay` / `delayedTaskCheckInterval`（`internal/jobq/asynqadapter`）
- 依存の既定値: River の `FetchPollInterval`、asynq の `TaskCheckInterval`
- 打ち切りの設定: `db.api_statement_timeout`（[DB 運用](database.md)）
- 版の行をロックして停止させた測定: `TestProbeIsolationPeerRulerStall`
- 停止中に投入を繰り返した測定: `TestProbeIsolationPeerRulerStallEnqueues`（投入は `rokuban enqueue`。API の書き込みは版の行を書くのでロックを待つ）
- 保持猶予を過ぎた番組がある停止の測定: `TestProbeIsolationPeerRulerStallEnded`
- k8s の base の引き手: `rokuban-worker-ruler` の `maxReplicaCount` と notifier の常駐 worker

</details>

## 測っていないこと

次の条件の値は無い。

- 2 つの site を別のプロセスや Pod に分けた構成
- CPU やディスクの帯域を使い切る取り込みの滞留
- ルールや番組が多く、ruler の評価そのものが長い site
- 3 つ以上の site
