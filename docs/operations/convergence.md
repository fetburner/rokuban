> [operations.md](../operations.md) §2「アラート設計」の一部。索引から辿る。

# 予約の反映と取り込みの収束時間

予約の反映と取り込みは、mirakc や DB の切断からも、プロセスの強制終了からも、90 秒以内に追いつく。例外は取り込みの転送中に強制終了された場合で、その録画の取り込みが 6 分余り止まる。

## 起点と確定点

時間は「操作や復旧の時刻」から「DB に確定した時刻」までで測る。試行が 1 回成功した時刻や、キューが空になった時刻は使わない。

| 対象 | 確定点 | 期限を決めるもの |
|---|---|---|
| 予約 | mirakc で観測した schedule を DB に保存した | 放送開始 |
| 取り込み | 原本の active なコピーを DB に公開した | 録画バッファの容量と EPG の保持猶予 |
| 転送 | 転送先のコピーを DB に公開した | 運用で期限を決めた必須コピーだけ |

予約が mirakc に届くのは、DB に確定するより早い。DB への保存は次の reconcile パスの観測なので、平常時でも定期の周期ぶん遅れる。

## 実測

条件は次のとおりである。秒は起点から確定点を最初に観測するまでで、観測の間隔は 0.1 秒である。

- 全ロールを 1 プロセスで動かし、定期ジョブはプロセス内で投入する
- PostgreSQL 16.16 + River、4 コア、ローカルディスク
- mirakc はモックで、録画は 8 MiB
- 切断は 90 秒。起点は、切断なら復旧、再起動ならプロセスの起動

| 状況 | 予約の確定（中央値 / 最大） | 取り込み（中央値 / 最大） | 件数 |
|---|---|---|---|
| 平常（操作が起点） | 17 / 29 | 0.6 / 0.7 | 各 10 |
| 同時負荷（録画 40 と予約 20） | 0.3 / 19 | 6 / 11 | 20 と 40 |
| mirakc が接続を拒否 | 47 / 59 | 1.6 / 1.6 | 各 5 |
| mirakc が無応答 | 47 / 55 | 8.6 / 8.6 | 各 5 |
| DB が切断 | 66 / 67 | 7.3 / 15 | 各 5 |
| SIGTERM で再起動 | 2.1 / 4.9 | 0.8 / 0.8 | 各 5 |
| SIGKILL で再起動（実行中ジョブなし） | 19 / 19 | 0.8 / 0.8 | 各 5 |
| `reconcile_pass` の実行中に SIGKILL | 20 / 79 | 0.7 / 0.7 | 各 5 |
| mirakc の無応答中の任意の時刻に SIGKILL | 19 / 21 | 測っていない | 5 |
| 取り込みの実行中に SIGKILL | 測っていない | 374 / 375 | 2 |

平常時と同時負荷では、予約が mirakc に届くまでは最大 0.3 秒だった。`ruler_pass` の実行中に SIGKILL した 5 回では、最大 18 秒だった。

mirakc は接続のたびに既存の record の保存イベントを再送する。取り込みが切断や再起動のあと数秒で追いつくのは、この再送があるためである。

<details><summary>根拠</summary>

- 測定の置き場: `internal/convergenceprobe`
- 平常と負荷: `TestProbeSteady` / `TestProbeLoad`
- 切断: `TestProbeMirakcRefused` / `TestProbeMirakcHang` / `TestProbeDBOutage`
- 再起動と、実行中のジョブが無いときの強制終了: `TestProbeSIGTERM` / `TestProbeSIGKILL`
- パスの実行中の強制終了: `TestProbeSIGKILLDuringPasses` / `TestProbeSIGKILLInMirakcHang` / `TestProbeSIGKILLDuringRuler`
- 取り込みの実行中の強制終了: `TestProbeSIGKILLDuringIngest`
- 接続時の再送を実 mirakc で確かめたテスト: `TestRecordLifecycle/RecordSavedResentOnConnect`

</details>

## 目標案

目標は実測の最大値に余裕を足した値で、この条件では超過も判定不能も無かった。実測のあとに決めた値なので、別の環境では測り直して確かめる。

| 対象 | 状況 | 目標 |
|---|---|---|
| 予約の確定 | 平常 | 45 秒 |
| 予約の確定 | 切断、再起動、強制終了からの復旧 | 90 秒 |
| 取り込み（8 MiB） | 平常 | 30 秒 |
| 取り込み（8 MiB） | 復旧 | 90 秒 |
| 取り込み（8 MiB） | 転送中の強制終了からの復旧 | 15 分 |

実際の録画の取り込み時間は大きさと回線で決まるので、秒の目標は置かない。未取り込みの件数が 1 時間以上 0 に戻らないときに調べる。

転送には一律の期限を置かない。期限を決めた必須コピーがある場合だけ、その置き場の公開を確かめる。

通知の閾値は、開始が近い未同期の予約を見る[アラート](alerts.md#開始前の未同期または観測不能)の `lead_seconds` を、復旧の目標（90 秒）に介入の余裕を足した値以上にする。

## 強制終了からの復旧

パスの実行中にプロセスが強制終了されても、起動し直せば次のパスが 90 秒以内に走る。同じパスの投入を合流させる期限を、パスごとに短く切ってあるためである。

強制終了されたパスの行は、実行中のまま締切まで残る。期限が無いと、その間のヒントと定期投入が全部その行に合流して消える。mirakc の無応答中は、30 秒ごとのパスが応答待ちで実行中に残りやすい。期限を付ける前は、その間の強制終了 5 回のうち 4 回で、次の予約が mirakc に届くまで 10 分前後かかった。

- `reconcile_pass` の期限は 30 秒で、定期投入の間隔と同じにする。これより短いと、mirakc が応答しない間に待ち行列が伸びる
- `ruler_pass` の期限は 5 秒で、プロセスが起動し直す時間より短くする。定期投入が 10 分ごとなので、期限の間に消えたヒントは次の編集か定期まで拾われない

ジョブの締切と `worker.rescue_stuck_jobs_after` を短くする形は採らない。両方を 2 分にして測ると、`reconcile_pass` は 168 秒と 198 秒で戻ったが、`ruler_pass` は約 620 秒のままだった。行を回収しても、次の定期投入まで誰もパスを投入しないためである。

代償は、期限より長いパスが、別のプロセスのパスと並走しうることである。並走したときの扱いは[重複抑止と並走の限界](../data/jobs.md#重複抑止と並走の限界)にある。

`epg_sync` と `record_sweep` には期限を付けていない。強制終了されると締切（10 分）まで次のパスが走らないが、どちらも遅れて困る予約の経路ではない。

<details><summary>根拠</summary>

- 期限: `reconcilePassCoalesceWindow` / `rulerPassCoalesceWindow`（`internal/jobs/spec.go`）
- 期限の契約: `jobq.Spec.CoalesceWindow`、共通契約テスト「coalescing window ends while the job runs」
- 合流の対象に実行中を含む: `pendingJobStates`（`internal/jobq/riveradapter/adapter.go`）。River は実行中を外す指定を拒む

</details>

## 計器は足さない

今ある計器で期限の近い異常を見分けられるので、メトリクスは足さない。

- 予約: 未同期の件数、最も近い開始時刻、snapshot の鮮度
- 取り込み: 未取り込みの件数とバイト数
- 転送: 転送待ちの件数と、試行が上限に達した件数

未取り込みの経過時間を出す計器は無い。件数が 0 に戻るかで代わりに見るので、録画が次々に終わる時間帯は遅れと区別できない。

## 測っていないこと

次の条件の値は無い。上の目標を当てはめる前に測る。

- CronJob と KEDA で動かす k8s 構成（reconcile の投入は 1 分ごと）
- 実機の mirakc、実際の大きさの録画、遅い回線
- 転送の切断や強制終了からの復旧
- `epg_sync` と `record_sweep` の実行中の強制終了

## 測り直し

測定は実バイナリを使い、30 分ほどかかる。結果の PROBE 行に全試行が出る。

```console
$ ROKUBAN_PROBE_CONVERGENCE=1 \
  ROKUBAN_TEST_DATABASE_URL='postgres://localhost:5432/postgres?sslmode=disable' \
  go test -count=1 ./internal/convergenceprobe -run Probe -v -timeout 90m
```

DB の接続数は、複数の一式を並行に動かすので 600 まで上げる。
