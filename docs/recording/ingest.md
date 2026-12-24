> [recording.md](../recording.md) §5「ingest パイプライン」のうち、転送方式と TS 統計の解析ジョブ（§5 の冒頭、5.1〜5.2）。索引から辿る。

## 5. ingest パイプライン

mirakc のエッジから Rokuban のアーカイブストレージへ録画データを取り込む一連の処理。**録画開始と同時に始まり、録画に追従する。**

### 5.1 転送方式: API pull 固定

ingest は mirakc の保存ディレクトリを直接読まず、全構成で API の HTTP pull に統一する。直読みでもディスク I/O は減らず、コピー自体が録画を守る耐障害設計になっているからである。

「monolith モードなら mirakc の basedir を直接読めるのでは」という案を検討し、HTTP loopback 経由を維持すると結論した。「同居時の basedir 直読み」は、loopback が実測でボトルネックになった時の最適化オプション（YAGNI）として残す。契約は、**mirakc とは常に API、自身のストレージとは常にファイルシステム**の 2 面で固定する（[storage.md](../storage.md) 参照）。

<details><summary>根拠</summary>

- 転送の入口: `records/{id}/stream` による HTTP pull

</details>

#### 直読みを採らない理由

直読みでも節約できるのは loopback の負荷だけで、ディスク I/O は減らない。コピーが録画を守る耐障害設計になり、コードパスも 1 本にできる。所有権も明確になる。

理由は次の 4 つである。

- basedir（リングバッファ）からメディアストレージへのコピー自体は必要で、直読みで節約できるのは loopback TCP のオーバーヘッドだけである。1 日数本・数十 GB では無視できる。追従では各ポーリングが返すのが直前の間隔ぶんの伸び（放送レートで数 MB）なので、その読み出しはページキャッシュに乗っており実ディスク読みはほぼ生じない
- 録画はシステム内で唯一のリアルタイム・リトライ不能な操作なので、ローカルディスクへ録画し、完了後にリトライ可能な転送をする、という分離は変えない。mirakc に最終保存先へ直接書かせる案は採らない。録画中の NAS/FUSE ストールが放送の欠損に直結するためである
- HTTP pull は monolith / 分散 / ハイブリッドの全構成で動く唯一の方法である
- basedir は mirakc の所有物で、Rokuban は API 越しの客に徹する

#### Range による追従

ingest は初回から Range 付きで追従し、空の差分に追い付いたときに読む record の status で録画の終了を判定する。通常の追従と切断後の再開を、同じ HTTP 契約で扱うためである。

reader は、最初の要求から Range を N=0 の位置で送り、各応答をリクエスト時点のサイズまでの有限な差分として読む。

**record の status が録画終了の権威である**（不変条件 5）。本文が空の Range に追い付いたときだけ status を読み、空ではない差分を読んだ直後には取り直さない。未知の status は終了とみなさず、連続失敗として再試行する。

```mermaid
flowchart TD
  A[Range を要求] --> B{差分は空か}
  B -- 空でない --> A
  B -- 空 --> C[status を取得]
  C -- 録画中 --> D[間隔をあけて待つ] --> A
  C -- 取消・失敗 --> H[観測した時点でキャンセルし temp は commit しない]
  C -- 録画済み --> E[同じ offset へ最後の Range を送る]
  E --> F{差分は空か}
  F -- 空 --> G[終了]
  F -- 空でない --> R[読み続ける] --> E
  C -- 未知 --> I[連続失敗として再試行] --> A
```

録画中なら待って Range を再要求する。通常の要求は 500ms 以上あけ、追い付いた状態が続けば 1 秒まで間隔を広げる。取消・失敗は、観測した時点で ingest の status hook がジョブをキャンセルし、temp を commit しない。最後の Range は送らない。録画済みの後は、同じ offset へ最後の Range を送り、空であることを確かめる。

追い付いた Range は、204・416・206 の 0 バイトで返りうる。録画中は終端のサイズを持たない Content-Range の組み立てが first/last を検査しないため、206 になる。これらの応答は接続障害として数えず、status を再取得する。未知の status・本文の切断・stall は、共通の連続失敗回数とバックオフを使う。204 は content file がまだ 0 バイトの状態で、録画開始直後に出る。これも同じく待つ。

<details><summary>根拠</summary>

- 追従する reader: `RecordFollowReader` が `Range: bytes=N-` を N=0 から送る
- status の取得: `GetRecord`
- 追い付き時に返りうる応答: `204` / `416` / `206`
- 録画中の 206: `ContentRange::without_size` が first/last を検査しない

</details>

#### Range を無視した 200 の扱い

**Range を無視した完全な応答は、offset が 0 のときだけ受理する。** offset が 0 より大きいときは、原因がログに残る形で失敗させる。

RFC 9110 はサーバが Range を無視して完全な表現を返すことを許す。offset 0 では本文が求めた差分と同一なので、そのまま受理してよい。

offset > 0 では本文が先頭から始まる。そのまま追記すると先頭から offset ぶんが二重になる。先頭を捨てて読むと、ポーリングごとに offset バイトを再転送する O(n^2) が気づかないうちに起きる。どちらも取らず、原因がログに残る形で失敗させる。フィルタを併用すると mirakc は Range を無視するので、この分岐はその構成でだけ到達しうる（ingest はフィルタなしで pull する）。

<details><summary>根拠</summary>

- Range を無視した応答の扱い（RFC 9110 が許す完全な表現）: `200`

</details>

#### 原本の形式の権威

原本の形式は、供給元の record が返す MIME を権威とする。ingest は放送種別、サービスの種別、ファイル名の拡張子、site の設定から形式を推測しない。

供給元の record が無い復旧走査（rescue）だけは例外で、拡張子（`.ts` / `.m2ts`）で原本とみなす。

形式は、ingest が record を最初に観測した時点で、供給元が返す `content.type`（MIME）で確定する（`GET /api/recording/records/{id}`）。同じ放送種別で別の形式を返す供給元も、別の種別で同じ形式を返す供給元もあるため、放送種別などからの推測は当てにならない。MIME のパラメータ（`; foo=bar`）は無視し、メディアタイプを大文字小文字を無視して比べる。

判定は、rel_path を予約する前の試行でだけ行う。形式は DB に保存しないが、rel_path が予約済みのチェックポイントがあることは、最初の観測で受け入れ済みであることを表す。再開した試行では判定し直さない。転送の途中で形式は変わらないものとして扱う。

| `content.type` | 扱い |
|---|---|
| `video/MP2T` | TS として受け入れる |
| 空 | 現行 mirakc の録画契約（TS だけを書く）に基づき TS として受け入れる。拡張子や放送種別からの推測ではない |
| それ以外 | 未対応。転送を始めず、原本を commit せず、エッジの record も消さずにジョブを終端する（`jobq.ErrDiscard`） |

未対応の形式を TS として成功させると、TS 固有の検査記録が非 TS の原本に付き、削除条件（§5.2）と再生方式の選択が誤る。形式を DB に保存するまでは、安全な拒否を選ぶ。拒否した record はエッジに残るので、録画そのものは失われない。代わりに、エッジのディスクを圧迫し続けるリスクがある。record_sweep が取り込みを再投入し、同じ判定で毎回終端するため、record は未取り込みのまま残る。未取り込みの総量とエッジのディスク残量で見える（[監視](../operations/monitoring.md)「ingest」）。形式ごとの扱い（原本保持など）は、形式を永続化する側のタスクで決める。

転送・再開・チェックポイント・世代照合・サイズ検証・原子コミットは、バイト列の形に依存しない。テスト専用の非 188 バイト境界のバイト列でも、Range の追従・clean handoff・サイズと SHA-256 の照合・commit が同じ手順で成立する。

TS の拡張子は `.m2ts`、配信の MIME は `video/MP2T` である。拡張子はファイル名テンプレートに含めず、形式が持つ値を reconciler が付す（[contentpath.md](contentpath.md)）。Rokuban が原本として受け入れる形式は現在 TS だけなので、既存資産のパス・URL・サイズ・バイト列は変わらない。

原本の形式を読む側は、形式を自分で仮定しない。形式ごとの違いは `originalformat.Format` のメソッドで引く。

| 読む側 | 形式から引くもの | 形式が対応しないとき |
|---|---|---|
| 原本の配信 | MIME（`ContentType`） | `application/octet-stream` で配る |
| 録画 API の `media.playbackUrl` と、その配信 | ブラウザの再生方式（`Playback`）。放送 TS の再生だけが URL を持つ | URL を返さず、配信も 404。web は encoded か再生なしに落ちる |
| CM 検出の入力 | ツールが読む入力の種類（`CMDetectInput`）。放送 TS の入力だけが、`input.ts` という名前の symlink で渡される | 入力を作らず、準備の段（stage は `setup`）で失敗する。形式は試行ごとに変わらないので、再試行せず `failed` で終端する |

エンコード・サムネイル・コマの生成は、入力の形式を FFmpeg に判定させ、`-i` の前に `-f` を付けない。FFmpeg が読める形式なら、形式を足してもこれらのジョブは変わらない。

形式は DB に保存しない（不変条件 11）。読む側は、ingest がコミットする形式（`originalformat.Committed`、現在は TS）を読む。コミットされる原本と取り込み中の temp は、ingest の判定で全て TS だからである。検査の対象判定（§5.2）と再生方式の選択はどちらも形式を見る形にしたが、どちらにも TS 以外の値を書く者がいない。そのため、値が 1 種類しかない列を先に足さない。第二の形式を受け入れるときに形式を永続化し、読む側が `Committed` の代わりに資産ごとの形式を受け取るように差し替える。その変更が触る場所は `Committed` の参照だけではない（[delegation.md](delegation.md)「第二形式の実測」）。形式を足すときに、旧資産のパスや URL を変えない。

<details><summary>根拠</summary>

- 形式の権威: `mirakc.ContentInfo.Type`（`content.type`）
- 形式の解決: `internal/originalformat` の `FromContentType`
- 未対応の拒否: `internal/ingest/ingest.go` の `resolveCommittableFormat`・`checkCommittable`
- 拒否する形式: `Committed` と一致しない形式
- 拒否したジョブの扱い: `jobq.ErrDiscard`（rel_path の予約前だけ）
- 例外の拡張子判断: `internal/catalog/rescue_scan.go` の `rescueAssetKind`
- 原本配信の MIME: `internal/streamer/streamer.go` の `lookupAsset`（`originalformat.Committed.ContentType`）
- 読む側が使う形式: `internal/originalformat` の `Committed`
- 再生方式: `internal/originalformat` の `Format.Playback`
- 再生方式で URL を決める: `internal/api/recordings_media_urls.go` の `recordingPlaybackURL`
- 再生方式で配信を断る: `internal/streamer/recording_ts.go` の `RecordingTS.Serve`
- CM 検出の入力の種類: `internal/originalformat` の `Format.CMDetectInput`
- CM 検出の入力: `internal/cmdetect/cm_input.go` の `linkCMInput`
- CM 検出で形式未対応を再試行しない: `internal/cmdetect/cm_detect.go` の `cmFailureState`
- 再生方式の回帰テスト（API）: `TestRecordingPlaybackURLFollowsFormatPlayback`
- 再生方式の回帰テスト（配信）: `TestRecordingTSRefusesFormatWithoutBroadcastTSPlayback`
- CM 検出の入力の回帰テスト: `TestLinkCMInput`
- CM 検出の終端の回帰テスト: `TestCMFailureState`
- 受け入れる形式が `Committed` と一致する回帰テスト: `TestResolveCommittableFormat`
- エンコードが形式に依存しない回帰テスト: `TestBuildFFmpegArgs_InputFormatIsProbed`
- 再開した試行で判定し直さない回帰テスト: `TestIngestWorker_ResumedAttemptDoesNotRejudgeOriginalFormat`
- 拡張子: `internal/originalformat` の `Format.Extension`（TS は `.m2ts`）
- MIME: `internal/originalformat` の `Format.ContentType`（TS は `video/MP2T`）
- 非 188 境界の回帰テスト: `TestIngestWorker_ResumesAndCommitsNonPacketAlignedBytes`
- 未対応形式の回帰テスト: `TestIngestWorker_RefusesUnsupportedOriginalFormatBeforeTransfer`

</details>

### 5.2 原本の検査ジョブ（TS 統計）

原本の統計は、コミット後の読み取り専用の検査ジョブがファイルから読んで採る。ingest 自身は原本のバイト列を解釈しない。

検査の実行・再収束・対象の同一性照合は形式に依存しない。ジョブの引数は録画と置き場だけで、形式ごとの解析と詳細は inspector に閉じる（TS は `internal/tsscan`）。完了は `media_asset_inspections` に「どの inspector が、どの内容のリビジョンとサイズで完了したか」として 1 行で記録する。TS の詳細（PID 別の統計とドロップ位置）は `drop_stats` / `drop_positions` に置き、完了の行と 1 tx で書く。

ingest は mirakc の status・長さ・SHA-256 を確認して原本をコミットする。コミット後に検査ジョブが active な原本を先頭から読み、188 バイト境界の統計を採る。採取する統計は、PID ごとの continuity counter 不連続、transport_error_indicator、scrambling_control の 3 つである。PID 別サマリを UI で表示する。解析ロジックは `internal/tsstat`、呼び出し元は TS の inspector に限る。

**完了と品質は別である。** 検査が完了したことは削除の条件になりうるが、ドロップが 0 であることは削除の条件でも正常の証拠でもない。逆に、未検査をゼロドロップとして表示してもいけない（`dropSummary` は完了が現在のときだけ付く）。現在の原本サイズと内容のリビジョンに一致する完了ができるまで、エンコード後に原本を消す方針の原本は削除対象にならない。解析後の全量読み出しにかかる追加コストは未検証である。

入力の形式は ingest が供給元の `content.type` で確定済みで、inspector はバイト列から形式を推測しない。TS の inspector は、同期を失ったバイト列から次の同期バイトへ復帰する `tsstat.Counter` にそのまま流すので、壊れたバイトや欠けたパケットを含む実録画でも統計を採って完了する。ファイル全体で TS パケットを 1 つも数えられないときだけ `ErrUnsupportedOriginal` で失敗し、統計も完了も書かない。空の統計で完了すると、検査の証拠なしに原本が削除可能になるためである。読み出し失敗・古い結果でも完了の行が無いので、原本は削除されない。

<details><summary>根拠</summary>

- 検査ジョブ: `ts_scan`（kind と物理キューは互換のため固定。実行内容は原本の検査）
- 完了の記録: `media_asset_inspections`（`inspector` / `scanned_size_bytes` / `content_revision`）
- 現在の完了の述語: view `current_inspected_originals`（inspector を問わず、必要な版の完了だけ）
- 削除対象にならない原本の方針: `until_encoded`
- 検査対象のパケットが 0 のときの失敗: `TestInspectorRejectsFileWithoutTransportStreamPackets`
- 壊れたバイトからの復帰: `TestInspectorRecoversFromDamagedBytes`
- 完了と品質の分離: `internal/inspection` の `ScanWorker` と `Committer`

</details>

#### 放送時刻のアンカーと先頭の映像 PTS

TS の検査は、統計と同じ読み出しで、放送時刻のアンカーと先頭の映像 PTS も採る。形は [record-sync](../schema/record-sync.md) にある。どちらも原本を消すと採り直せない。

「先頭の映像フレームの PTS」は、ファイルで最初に現れた映像の PES ヘッダの PTS と定義する。`ffprobe` の映像の `start_pts` と、合成した TS 11 本（MPEG-2 と H.264、途中で切ったものと open GOP を含む）で一致した。実録画では未検証である。デコードできる最初のフレームの PTS ではない。

`ffprobe` を使わないのは、検査ジョブが原本を 1 回読むだけで済むからである。別のジョブにすると書き手と完了の記録が 1 組増える。また参照構成の検査ジョブは、ffmpeg の無いイメージで動く。

検査の完了は版を持つ。版が古い完了は、削除の条件にも定期パスの「検査済み」にも数えないので、原本が残る録画は読み直される。ドロップ統計の表示は版を見ない。原本を消した録画は読み直せないためである。

<details><summary>根拠</summary>

- 版: `store.TSInspectionVersion`（view `current_inspected_originals` の必要版と一致させる）
- 読み直し: `TestTSScan_ReinspectionAddsClockRows`
- `ffprobe` との一致の測定: ffmpeg 6.1.1

</details>

#### 判定の規約（誤検知を出さないために必要なもの）

実放送で誤検知を出さないために、NULL パケットや規格が許す重複などを除いて数える。この規約を守って初めて、既知の良品でドロップが 0 になる。

continuity counter の不連続を数えるだけでは、実放送で大量の誤検知が出る。実測した既知の良品（NHK 総合、5.3GB / 2841 万パケット）では、`discontinuity_indicator` が 230 回立っていた。規約は次の通り。

| 規約 | 扱い |
|---|---|
| NULL パケット（PID 0x1FFF） | CC は意味を持たないので統計対象外 |
| payload なしパケット（`adaptation_field_control` が `00` / `10`） | CC は増えない。増えていたら payload 付きパケットの欠落として数える |
| `discontinuity_indicator` | CC の不連続は正常。基準を取り直す |
| CC が直前と同じ + payload が同一 | 規格が許す重複。1 回までは正常、2 回以上は異常 |
| CC が直前と同じ + payload が相違 | 重複ではなく 15 個（16n-1）欠落。CC が一周して直前と一致している |
| PID の初回パケット | 基準がないので数えない |
| `transport_error_indicator` | error に数え、CC の追跡から外す（後述） |
| `transport_scrambling_control` | `00` 以外を異常として数える |

**16 の倍数の欠落は原理的に検知できない。** CC は 4 ビットなので、ちょうど 16n 個欠落すると CC が期待値と完全に一致し、payload を見ても正常な次のパケットと区別がつかない。これは規格上の限界で、他実装も同じである。

#### 検証方法

既知の良品に対する差分テストで誤検知がないことを確かめ、検知側は同じファイルをメモリ上で壊して確かめる。

差分テストは、別実装で drop / error / scrambled がいずれも 0 と確認済みの .m2ts を `ROKUBAN_TEST_TS_FILE` に指すと有効になる。ファイルは巨大かつ著作物なのでリポジトリには置かない。

clean なファイルでは、誤検知がないことしか確かめられない。そこで検知側は、同じファイルをストリーム処理中にメモリ上で壊して検証する（欠落・TEI・scrambling を注入する）。ディスクに改変コピーは作らない。

<details><summary>根拠</summary>

- 既知の良品に対する差分テスト: `internal/tsstat/integration_test.go`

</details>

#### [tspacketchk](https://github.com/kaikoma-soft/tspacketchk) との差分

判定ロジックは tspacketchk とほぼ一致している。違えているのは、TEI パケットの CC を信用せず、追跡を打ち切って次のパケットで基準を取り直す 1 点だけである。

重複を payload 比較で見分ける点と、payload なしパケットの CC を検査する点は、同実装から取り入れた。**TEI パケットの CC を信用しない。** tspacketchk は TEI 時に error を数えつつ CC を更新するため、直後のパケットで drop も 1 数える。1 つの破損が error と drop の両方に計上される。Rokuban は TEI 時に継続性の追跡を打ち切り、次のパケットで基準を取り直す。破損の実数を二重に数えないことを優先した。
