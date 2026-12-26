> [operations.md](../operations.md) §2「アラート設計」の一部。索引から辿る。

# 片方の site の障害がもう片方に及ぶか

mirakc の切断や無応答、取り込みの滞留、強制終了は、もう片方の site の予約と取り込みを遅らせなかった。例外は ruler で、片方の評価が止まると、もう片方の予約も待たされる。

## 共有するものと分かれるもの

mirakc に触る仕事のキューは site ごとに分かれ、ruler のキューと DB は共有する。

| 仕事 | キュー | 並列数 |
|---|---|---|
| 取り込み、予約の反映、record の突き合わせ、EPG の同期 | site ごと | それぞれの指定どおり |
| ruler の評価 | 全 site で 1 本 | 1 プロセスあたり 1 |

DB とプロセスが止まる故障は全 site に及ぶので、site 局所の障害には数えない。その場合の時間は[収束時間の実測](convergence.md)にある。

## 実測

条件は[収束時間の実測](convergence.md#実測)と同じで、2 つの site を 1 プロセスで持つ。健全側で予約と録画の終了を起こし、もう片方を故障させたまま測る。秒は健全側の値である。

| 故障させた側の状況 | 予約が mirakc に届くまで（最大） | 予約の確定（中央値 / 最大） | 取り込み（最大） | 件数 |
|---|---|---|---|---|
| 故障なし | 0.2 | 15 / 28 | 0.7 | 10 |
| mirakc が接続を拒否 | 0.2 | 15 / 29 | 0.7 | 10 |
| mirakc が無応答 | 0.2 | 20 / 27 | 0.7 | 10 |
| 録画の転送が止まり 20 件が滞留 | 0.2 | 15 / 24 | 0.7 | 10 |
| 意図を書き換え続ける（毎秒 1,000 件以上） | 0.2 | 11 / 30 | 0.7 | 10 |
| `reconcile_pass` の実行中に SIGKILL | 0.1 | 20 / 29 | 0.8 | 5 |
| ruler の評価が DB の行ロックで停止 | 30 | 38 / 42 | 0.7 | 3 |

故障させた側の mirakc が切れたまま再起動しても、健全側の予約は起動から 3.5 秒以内に確定した。`reconcile_pass` の実行中に SIGKILL しても、故障させた側の予約は約 20 秒で確定した。

故障させた側は、復旧から 60 秒以内に予約も取り込みも追いついた。

意図を書き換え続ける間も、書き換えられる側の ruler の評価は 5 分余りで 552 回確定し、失敗は無かった（[書き換えが続いても予約の評価は進む](load.md#書き換えが続いても予約の評価は進む)）。5 分余りの終わりに ruler のキューで待っていた行は 3 件だった（[もう一度評価するジョブ](../recording/ruler.md#もう一度評価するジョブ)）。

<details><summary>根拠</summary>

- 故障なしと切断: `TestProbeIsolationBaseline` / `TestProbeIsolationPeerRefused` / `TestProbeIsolationPeerHang`
- 滞留と書き換え: `TestProbeIsolationPeerBacklog` / `TestProbeIsolationPeerChurn`
- 再起動と強制終了: `TestProbeIsolationRestartPeerDown` / `TestProbeIsolationPeerKilledPass`
- ruler の停止: `TestProbeIsolationPeerRulerStall`

</details>

## ruler の停止は site を越える

ruler のキューは 1 本で並列数が 1 なので、片方の site の評価が終わるまで、もう片方の評価は始まらない。

行ロックで止めた場合、健全側の予約が mirakc に届くまで 30 秒かかった。`db.api_statement_timeout` の既定がロック待ちを打ち切るためである。この値を 10 分にすると、ロックを解くまでの 90 秒がそのまま遅れになった。

`statement_timeout` は 1 つの文にしか掛からない。文の数やルールの量で長くなる評価は、パスの締切（5 分）まで待たせると考えられる。これは測っていない。

停止している間に投入を繰り返すと、合流の期限（5 秒）を過ぎた投入は別の行になり、健全側の前に並ぶ。測定では、行ロックで止まるパスを 1 件投入し、その後 6 秒おきに 3 件投入した。止まった側の行は合計 4 件で、期限なしでは合流して 1 件になる。最後の投入の直後に健全側で予約を起こし、行ロックは停止の約 90 秒後に解いた。値は予約が mirakc に届くまでの秒で、各 3 件の全試行である。

| `db.api_statement_timeout` | 期限 5 秒 | 期限なし |
|---|---|---|
| 既定（30 秒） | 72 / 72 / 72 | 12 / 12 / 12 |
| 10 分 | 72 / 72 / 72 | 72 / 72 / 72 |

既定の値では、期限が無ければ、実行中の行が打ち切られると健全側が走る。期限があると、後ろの行も順にロックを待ち、健全側はロックを解くまで待った。停止がもっと長ければ、止まった側の行の数だけ打ち切りを待つと考えられる。これは測っていない。

版の行がロックされている間は、版を書く契機のヒントが届かない。予約の意図や上書き、ルールの API の書き込みは同じ行を書くので、ロックを待ち、commit するまでヒントを投入しない。`epg_sync` の完了も版を進める所で待つ。ただし `statement_timeout` で待ちが打ち切られると、版を進めないままヒントを投入する。そのため、行ロックの停止で行が溜まるのは、主に手での投入と定期投入である。編集のヒントで行が溜まりうるのは、ロック以外の理由で評価が長い場合で、これは測っていない。

並列数を一時的に 2 にすると、健全側の予約は 0.1 秒で mirakc に届いた。これは止まった側の行が 1 件の条件である。

k8s の base は ruler のキューを複数の worker が引く。ただし止まった site の行が複数あれば、複数の worker を占有しうる。全部が埋まれば健全側は待つと考えられる。これは測っていない。

未解決: 止まった site の行が、後ろの site を待たせることへの対処は決めていない。案は 2 つある。ruler が site ごとのロックを取れなければ後回しにする形と、ruler のキューを site ごとに分ける形である。並列数を site の数にするだけでは、止まった側の行が複数あると足りない。

<details><summary>根拠</summary>

- キューの並列数: `queue(jobs.RulerQueue, 1)`（`cmd/rokuban/workerspec.go`）
- site で分けるキュー: `siteBoundQueueNames`（`internal/jobs/queue.go`）
- 打ち切りの設定: `db.api_statement_timeout`（[DB 運用](database.md)）
- 版の行をロックして停止させた測定: `TestProbeIsolationPeerRulerStall`
- 停止中に投入を繰り返した測定: `TestProbeIsolationPeerRulerStallEnqueues`（投入は `rokuban enqueue`。API の書き込みは版の行を書くのでロックを待つ）
- 版の行を書く経路: `bumpRulerInputRevision`（`internal/store/pgstore`）と `EpgSyncWorker`（`internal/worker/epg.go`）
- 期限なしの値: `rulerPassCoalesceWindow` を一時的に 0 にして同じ測定を回した
- k8s の base の引き手: `rokuban-worker-ruler` の `maxReplicaCount` と notifier の常駐 worker

</details>

## 測っていないこと

次の条件の値は無い。

- 2 つの site を別のプロセスや Pod に分けた構成
- CPU やディスクの帯域を使い切る取り込みの滞留
- ルールや番組が多く、ruler の評価そのものが長い site
- 3 つ以上の site
