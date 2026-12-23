# 字幕サイドカーの扱い

字幕はエンコード済みファイルとは別の派生物として行を持ち、公開・配信・削除はその行で決まる。行の無い既存の字幕ファイルは削除 reconcile が取り込む。

> [ストレージ契約](contract.md)の「字幕サイドカー」の分割本文。

字幕を有効にしたエンコードは、動画の隣に同じ basename の `.vtt` を書き、`media_assets` の `kind = 'subtitle'` の行として encoded と同じ transaction で公開する。

公開・配信・転送・削除・孤児は、この行とコピー表で決まる。encoded の rel_path から字幕のパスを推測しない。隣に置くのは公開時の命名だけで、転送先のキーは字幕の行ごとに別に決まる。ARIB 外字・ルビは libaribcaption のテキスト化により Unicode 私用領域または近似字へ落ちるため、画像字幕と同じ見た目を保証しない。

字幕の寿命は、同じ録画・同じ profile の encoded に連動する。

- 現行の字幕は、encoded と同じ `derived_generation` を持つ。encoded を新しい世代で公開して字幕が出なければ、古い字幕は配信されない。
- encoded の世代が字幕より進むか、encoded の未削除のコピーが 1 つも無くなった字幕は、view `obsolete_subtitle_assets` に現れ、削除 reconcile が消す。
- ごみ箱と配置の削除は、他の派生物と同じ腕が字幕の行を消す。
- 壊れた転送元の字幕コピーは退役させない。字幕だけを作り直す経路が無いためである。

削除ブレーカーは、版と一緒に消える字幕を件数に数えない。数えるのは、元の encoded を失った字幕だけである。

行の無い既存の `.vtt` は、削除 reconcile が取り込む。migration と catalog の復元は、調べていない encoded のコピーを `subtitle_sidecar_backfill` に積む。削除 reconcile は置き場を Head し、`.vtt` があれば字幕の行を作り、無ければ queue から消す。本体も `.vtt` も見えないコピーは queue に残す。置き場の不調と区別できないためである。取り込みはファイルを書き換えない。取り込みに失敗しても、削除は進める。

取り込みは 1 パスで置き場ごとに 2 分までで打ち切り、残りは次のパスが拾う。FS の置き場では、実体が無いと観測されたコピーを、観測が消えるまで調べない。S3 の置き場にはこの観測が無いので、毎回先頭から調べ直す。

同じ版の字幕の行が既にあるときは、取り込む側がより新しい世代か、行の現行世代に active なコピーが無い場合だけ差し替える。

転送先のキーは行ごとに別なので、転送後の動画と `.vtt` の名前は揃わない。catalog 無しの rescue は、動画の隣に無い字幕を登録しない。

<details><summary>根拠</summary>

- 同じ transaction での公開と、世代違いの拒否（両 DB の契約テストのサブテスト）:
  - `encoded publication writes its subtitle in the same transaction`
  - `encoded publication rejects a subtitle of another generation`
- 取り込みと削除の候補（両 DB）: `TestMediaDeleteStoreContract`
- 取り込みの worker: `TestDeleteReconcileWorker_BackfillsExistingSubtitleSidecar`
- 古い字幕の削除: `TestDeleteReconcileWorker_DeletesObsoleteSubtitle`
- 本体が見えないときは queue に残す: `TestDeleteReconcileWorker_SubtitleBackfillKeepsItemWhenEncodedIsMissing`
- ブレーカーの件数: `TestDeleteCandidateTotalsCountOnlyObsoleteSubtitles`
- 取り込みの打ち切り: `TestBackfillSubtitles_StopsAtTimeBudget`
- 結果を書く前のマウント確認: `TestBackfillSubtitles_RechecksMountBeforeRecordingTheResult`
- 空の `.vtt` は登録しない: `TestDeleteReconcileWorker_SubtitleBackfillSkipsEmptySidecar`
- 公開と重なった取り込みは公開を待つ（両 DB）:
  - `subtitle backfill waits for a concurrent publication`
- 実体が無いと観測されたコピーは調べない（両 DB）: `subtitle backfill defers a missing copy`
- 壊れた字幕の転送元を残す: `TestStorageTransferWorkerKeepsCorruptSubtitleSource`
- 行の無い `.vtt` は配信しない: `TestRecordingFile_Subtitles_FileWithoutRow_NotFound`

</details>
