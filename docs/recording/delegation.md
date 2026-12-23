> [recording.md](../recording.md) §1「方針」・§2「mirakc に任せること」の一部。索引から辿る

## 1. 方針: mirakc への全面委譲

録画はリアルタイムでハードウェアに依存するので、エッジの mirakc に全面的に委譲する。サーバー側に残るのは、ルール評価・予約の生成・mirakc への宣言的同期というコントロールプレーンだけである。TS のストリーム処理は行わず、例外は原本のコミット後の読み取り専用の統計採取だけである。

**「録画（リアルタイム・ハードウェア依存）はエッジの mirakc に、それ以外はサーバー側で弾力的に」**

コントロールプレーンは、k8s コントローラと同型のレベルトリガーのループで動作する。予約は desired state として生成する。統計採取は、原本のコミット後に非同期の解析ジョブが行う（[ingest](ingest.md) §5.2）。TS のストリーム処理とは、録画・demux・変換のことである。

### 例外の境界

PSI（PAT / PMT）を読むのは、PID の種別（映像・音声）を統計に出すためである。TOT と映像の PES ヘッダは、録画の時間軸を放送時刻へ結び付けるために読む。どれも記述子は一切読まない。記述子を読まないことが歯止めの本体で、機械的に判定でき、EIT の解析も自動的に排除される。

この境界を条文として固定する。PSI で読む範囲は、PAT / PMT から ES の PID と種別までである。SI は TOT の `JST_time`（`section[3:8]`）だけ、PES は映像の `stream_id` と PTS だけを読む。

PID 数値だけの統計では、映像が壊れたのか、EIT が数回落ちただけなのかを区別できず、運用判断に使えない。そこで解析ジョブが PSI を読む。

| 許す | 許さない |
|---|---|
| PAT / PMT のセクション再構成 | 記述子を一切読まない |
| ES ループの PID と種別の読み取り | TDT / EIT / SDT / NIT の解析 |
| 固定 PID の静的表による命名 | ES ペイロードの解釈 |
| PID と種別の対応を統計メタデータとして記録 | PSI を根拠にした EPG プロジェクションの補正 |
| 適応フィールドの不連続指標と PCR の読み取り | TS の書き出し・変換・demux |
| TOT の固定部 `JST_time` の読み取り | TOT の記述子ループの長さと中身の読み取り |
| 映像の PES ヘッダの `stream_id` と PTS の読み取り | PES の中の ES の解釈 |

表の見方は次の通り。記述子には `component_tag` も含む。固定 PID は PAT / CAT / NIT / SDT / EIT / TOT で、名前付けに解析は要らない。ES ペイロードの解釈には、字幕のデコードや映像解析が入る。不連続指標と PCR は、ドロップ位置の経過時刻と放送時刻のアンカーにだけ使う。TS の書き出し・変換・demux は、この不変条件の本体である。

TOT は CRC を通り、時分秒が BCD として妥当なものだけを採る。TDT は CRC が無いので読まない。`JST_time` が日本標準時（+09:00）であることが、Rokuban のコードに入る ARIB の知識の 1 点である。

<details><summary>根拠</summary>

- 許さない記述子: `component_tag` も含む
- 読んでよい ES ループの項目: `elementary_PID` と `stream_type`
- 読んでよい適応フィールドの項目: `discontinuity_indicator`

</details>

#### 記述子の扱い

EIT の解析が自動的に排除されるのは、EIT の中身が記述子だからである。記述子を取得する関数を呼んでいたら、レビューで落ちる。

<details><summary>根拠</summary>

- 機械判定の条件: `Descriptors()` を呼んでいたらレビューで落ちる

</details>

#### 字幕と文字スーパー

字幕と文字スーパーは区別しない。守りたいのは映像と音声なので、ストリーム種別だけで足りる分類にとどめる。

ARIB では両者とも private PES で、区別には記述子タグ 0x52 の `component_tag` が必要になる。

この割り切りで、ARIB 固有の知識が Rokuban 自身のコード（Go と `web/src`）に一切入らない。`stream_type` は ISO/IEC 13818-1 の標準値だからである。既存依存の gots が必要なものを全て持っており、自前実装はセクションの取り回しだけになる。

<details><summary>根拠</summary>

- 字幕と文字スーパーの種別: `stream_type = 0x06`（private PES）。区別に要るのは記述子タグ 0x52 の `component_tag`
- 既存依存: gots の `IsVideoContent()` / `IsAudioContent()`

</details>

#### 解析の失敗と PMT の更新

PSI 解析の失敗は、ingest の失敗にしない。種別が不明なら PID 数値のまま表示する。壊れた PMT で、転送や原本のコミットを失敗させない。

PMT は原本内で更新されうる。version の更新や、番組の境目での PID の再割り当てである。同一 PID の分類が途中で変わった場合は、最後に見たものを採用する。

### ブラウザにも同じ境界を適用する

ブラウザでは、放送 TS や ARIB の構造を読む処理を Rokuban 自身のコードに置かず、条件を満たすライブラリに閉じる。Go は §1「例外の境界」のままで、ライブラリ越しでも TS のストリーム処理をしない。

放送 TS や ARIB の構造を読むライブラリを取り込めるのは、次の条件を全て満たすときに限る。

- 解釈が公開 API の内側で閉じる。`web/src` が受け取るのは秒や寸法などの値と、中身を読まず次のライブラリに渡すバイト列だけである。例として、再生ライブラリが渡す字幕 PES をそのまま aribb24.js に渡す
- `web/src` は PID、テーブル ID、記述子タグ、PES ヘッダなど放送の構造を読まない
- `web/dist` に同梱して notice を置けば足りるライセンス（MIT・Apache-2.0 など）である。LGPL のものは配布イメージに入れない
- 機械判定の許可リストに名前がある

取り込んだライブラリの一覧は docs に写さない。許可リストを権威とし、置き場は `web/tests/broadcast-ts-boundary.test.ts` とする。

以前は ARIB の知識を `web/src` から締め出すために、ブラウザへ放送 TS を渡さなかった。解釈をライブラリに閉じれば、放送 TS を渡したまま同じ目的を果たせる。

#### 機能ごとの判定

放送 TS を読む場所で機能を分けると、原本のブラウザ再生とオフライン保存は境界に整合する。データ放送は、境界ではなく機能範囲で保留する。

| 機能 | 放送 TS を読む場所 | 判定 |
|---|---|---|
| 原本のブラウザ再生（放送 TS の変換・復号） | ブラウザ（取り込んだライブラリの中） | 整合 |
| オフライン保存 | なし | 整合 |
| 実況コメントの時刻合わせ | 検査ジョブが TOT と PES ヘッダを読む | 整合（上の例外表） |
| データ放送 | ブラウザ | 機能範囲で保留 |

表の補足は次の通り。オフライン保存は encoded を保存するので、放送 TS を読まない。

実況コメントの時刻合わせには、サーバー側は放送時刻のアンカーを原本の検査で採る。原本を消すと採り直せないので、実況より先に採る。最初の読み手はドロップ欄の放送時刻である。データ放送は [overview.md](../overview.md) §保証する構成と機能の範囲により保留する。

#### 機械判定

境界は 2 つの機械判定で守る。Go は import を 1 つのパッケージに閉じ、Web は放送 TS を扱うライブラリのうち、許可リストにないものを本番の依存から締め出す。

Go は `.golangci.yml` の depguard（`ts-inspection`）が、gots の import を `internal/tsstat` に閉じる。Web は `web/tests/broadcast-ts-boundary.test.ts` が検査する。e2e の計器が基準として放送 TS を読むことは許すので、`devDependencies` は対象にしない。

### 原本の形式を足すときに変えてよい範囲

TS 以外の原本の形式を足すとき、変えてよいのは形式や供給元に固有の実装、組み立て、形式ごとの表示だけである。予約・状態遷移・転送・削除ポリシーは変えない。

**形式ごとに分岐した共通層は、形式を足すたびに原本保全の保証を検証し直させる。** 録画の不可逆な損失が起きるのは、予約・状態遷移・転送・削除の 4 つである。

| 変えてよい | 変えない |
|---|---|
| 形式固有の解析・検査 | 予約と schedule の同期 |
| 供給元のアダプタ | 録画の状態遷移 |
| 組み立てとテスト補助 | 原本の転送・再開・コミット |
| 形式ごとの再生方式と表示 | 原本の削除条件とジョブ制御 |

これ以外の共通層を変えるなら、その変更は共通層への漏れである。漏れの根拠と最小の是正案を残す。

原本の形式・放送種別・コーデック・再生能力は別の概念として扱い、どれからも他を推測しない。BS4K という放送種別から MMT/TLV を推測すると、同じ種別で別の形式を返す供給元や、別の種別で同じ形式を返す供給元を誤って扱う。

形式を足す前と後の差分は、`scripts/formatdeps` の `cost` で層ごとのファイル数・単位数と、共通層から形式固有のパッケージへの新しい import を数える。どのパスがどの層に当たるかの権威は、同じスクリプトの層の定義にある。

<details><summary>根拠</summary>

- 差分を数える道具: `scripts/formatdeps/formatdeps.mjs`（`cost BASE HEAD`）
- 層の定義: 同ファイルの `LAYERS`（`adapter` / `wiring` / `frozen` / `common`）
- 変えないに当たる層: `frozen`
- 形式の依存を固定 commit で数える: `inventory` / `deps`

</details>

#### 第二形式の実測

テスト専用の第二形式で、取り込みから保全の条件までを通した。転送・再開・コミット・検査・保全は形式に依らずに通る。ただし第二形式を本番で受け入れるには、変えない層を含む 5 か所の変更が要る。

テスト専用の形式は、可変長のフレームを並べただけで、188 バイトのパケットも PID も CC も持たない。MMT/TLV のプロトコルは模していない。

確かめたことは次の通りである。

1. 供給元の接続がフレームの途中で切れても、続きから取り込み、原本はバイト単位で保たれる。
2. TS の検査器は完了を書かずに拒み、原本は検査待ちのまま削除できない。
3. 第二形式の検査器が完了を書くと、保全の条件を満たす。TS の詳細は付かない。
4. 第二形式は、TS の再生方式・CM 検出の入力・TS の MIME に渡らない。

第二形式の MIME をそのまま返す供給元からは、ingest が転送前に拒む。上の縦切りでは、供給元に TS を名乗らせて受け入れた後の経路を通した。ingest は形式の名乗り以外にバイト列を読まないので、名乗りは受け入れの判定にしか効かない。

| 第二形式の受け入れで変える所 | 層 | 是正案 |
|---|---|---|
| ingest の受け入れ判定 | frozen | 形式を永続化する PR で、受け入れる形式の集合を originalformat に移し、ingest から形式の名前を消す |
| 形式の永続化 | frozen（migrations） | 値が 2 種類になる PR で列を足す（不変条件 11）。この 1 回は避けられない |
| 原本のファイル名の拡張子 | frozen（reconciler） | 予約時に TS の拡張子で保存先の名前を決めている。コミット時に、受け入れた形式の拡張子へ付け直す |
| 検査の完了の書き込み口 | common（store）・frozen（migrations） | 形式ごとに詳細の表と書き込み口を足す。詳細の無い形式には、完了だけを書く口を足す |
| 検査器の選び方 | common（worker） | 永続化した形式で検査器を選ぶ。TS の検査器はバイト列を嗅ぎ分けないので、試し読みで選ばない |

拡張子と検査器の選び方は、形式を読む側を数える基準（`Committed` の参照）に現れない。拡張子は予約時に TS を直接渡しており、検査器は組み立てで 1 つに固定している。

<details><summary>根拠</summary>

- 縦切り: `internal/ingest/second_format_test.go` の `TestSecondFormatSlice_TransferInspectAndRetain`
- テスト専用の検査器: 同ファイルの `framedInspector`（`TestFramedInspectorAcceptsOnlyWholeFramedOriginals`）
- 第二形式の MIME の拒否: `TestIngestWorker_RefusesUnsupportedOriginalFormatBeforeTransfer`
- 受け入れ判定: `internal/ingest/ingest.go` の `resolveCommittableFormat`
- 予約時の拡張子: `internal/reconciler/reconciler.go` の `buildContentPath`（`originalformat.TS` を渡す）
- コミット時のファイル名: `internal/ingest/ingest.go` が供給元の `content.path` の末尾をそのまま使う
- 完了の書き込み口: `store.TSInspection` の `CommitTSInspection`（縦切りは TS の詳細を空で書く）
- 検査器の組み立て: `internal/worker/worker.go`（`tsscan` の検査器だけを組み立てる）
- TS の検査器が嗅ぎ分けない: `internal/tsscan/worker.go` の `Inspector.Inspect`
- 読む側を数える: `git grep -n 'originalformat\.Committed' -- '*.go'`

</details>

#### 実機の MMT/TLV で別途確かめること

テスト専用の形式が通っても、実際の MMT/TLV が扱えることにはならない。実機の原本で、少なくとも次を確かめる。

- 供給元が返す形式の名乗りと、途中からの取得・長さ・SHA-256 の振る舞い
- MMT-SI の解釈と、番組の境界・時刻の扱い（録画の開始と終了の追従）
- ACAS の復号を供給元に任せたままにできるか
- HEVC・HLG の派生物の生成と、ブラウザでの再生方式
- CM 検出のツールが原本を読めるか
- 検査器の読み取り速度が、検査の締切（6 時間）に収まるか

候補の供給元として DMirakurun を見た判定は [dmirakurun.md](dmirakurun.md) にある。

---

## 2. mirakc に任せること

mirakc の録画機能は、分散システムのバックエンドとして都合の良い性質を持つ。予約は mirakc 側で永続化され、チューナーの調停も mirakc に一元化され、録画物と状態の変化は API とイベントで取り出せる。

### schedule API による予約

予約の登録は、mirakc の schedule API に番組 ID 単位で行う。スケジュールは mirakc 側で永続化されるので、Rokuban が落ちていても録画は走る。

mirakc 自身が止まると、録画は切れる。録画中に SIGTERM で止めると、record は止めた時刻で finished になり、起こし直しても放送中の残りは録らない。SIGKILL では record が recording のまま終わらない。EPG を保存しない設定では、起こし直した直後に開始前の予約も消える。止め方と運用の手順は [mirakc の停止と録画](../operations/mirakc-stop.md)にある。

<details><summary>根拠</summary>

- 登録: `POST /api/recording/schedules`（programId 単位）
- 永続化先: `recording.basedir/schedules.json`
- mirakc を止めて起こしたときの測定: `internal/mirakc/conformance/restart` の `TestMirakcRestart`（`mirakc 4.0.0-dev.0` 相当の pin）

</details>

### チューナー調停

チューナーの調停は、mirakc の優先度機構に一元化する。ライブ視聴・録画・（併用する場合の）KonomiTV 等が同じ mirakc に載っても、いざという時は録画が勝つ。

<details><summary>根拠</summary>

- 優先度機構: `X-Mirakurun-Priority` 相当 + schedule options の `priority`

</details>

### PSI/SI 追従 --- 追従するのは終了だけ

録画が追従するのは番組の終了だけである。終了は放送波の EIT に従って終端で切る。開始は追従せず、予定の少し前にチューナーを開くだけなので、開始が大きく繰り下がると録画失敗になり、遅れて録ることはない。

終了は、TS 内の EIT[p/f] に追従する。既定のプログラムフィルタが録画ストリームの EIT[p/f] からイベント時刻を取り、その終端で切る。

長さが確定した延長には追従する。未解決: present の長さが一度でも未定尺になると、予約対象が終わって次の番組が present になっても録画が止まらなかった。途中で長さを確定させても、EIT schedule を先に延ばしても同じだった。原因は確かめていない。

#### 開始の追従

開始は追従しない。賭けている。予定の 15 秒前に対象イベントがまだ following に見えている範囲の繰り下げなら録れ、それより大きな繰り下げは録画失敗になる。

mirakc は、EPG 予定時刻の 15 秒前にチューナーを開くだけで、その時刻自体は放送波を見ていない。プログラムフィルタはそこから EIT[p/f] を見て、対象のイベントが present なら流し、following なら待つ。どちらでもなければ、待たずに失敗する。

待たせる `--wait-until` は、録画経路では一切渡されない。`server.program-stream-max-start-delay` は `/api/programs/{id}/stream` 専用の設定で、予約録画には効かない。

```mermaid
flowchart TD
    open[予定の 15 秒前にチューナーを開く] --> eit{対象イベントの位置}
    eit -->|present| rec[流して録画]
    eit -->|following| wait[待つ]
    wait -->|present になったら| rec
    eit -->|どちらでもない| fail[待たずに録画失敗]
```

つまり繰り下げに耐えるのは、予定の 15 秒前に、対象イベントがまだ following に見えている範囲だけである。数分押している程度なら following のまま残るので、実境界で録れる。p/f の並びが入れ替わるほどの繰り下げは録画失敗になり、遅れて録ることはない。延長・繰り下げの通知と、理由付きの失敗は、ここを観測するためにある。

内容の印を入れた合成 TS で測ると、境界のずれは次のように分かれた。予定の 15 秒前より前に流れた分だけが欠け、それ以外のずれは録れる。

| 内容のずれ | 結果 |
|---|---|
| following に見えている繰り下げ（present の切り替わりが内容より遅れても同じ） | 全部録れる。予定の開始から録るので、前番組の末尾も入る |
| 予定の 15 秒前より後の早まり | 全部録れる |
| 予定の 15 秒前より前の早まり | チューナーを開く前の分が欠ける |
| p/f のどちらにも現れない繰り下げ | 待たずに失敗する（`need-rescheduling`） |
| チューナーを開く前の EIT schedule の更新 | 予約を組み直し、全部録れる |

未検証: 合成 TS は秒単位のずれで、実放送の数分〜数時間のずれと実機では測っていない。

<details><summary>根拠</summary>

- 対象イベントの照合に使う識別子: `eid`
- 終了に追従するフィルタ: 既定の `filters.program-filter`（`mirakc-arib filter-program`）。`--end-margin=2000`
- チューナーを開く時刻: 予定の 15 秒前（`PREP_SECS`）
- 待たずに失敗する経路: `might have been canceled` を出して `stop_`
- 待たせる引数: `--wait-until`
- 予約録画に効かない設定: `server.program-stream-max-start-delay`（`/api/programs/{id}/stream` 専用）
- 繰り下げの通知と理由付きの失敗: `recording.rescheduled` / `need-rescheduling` / `removed-from-epg`、失敗は `recording.failed`

</details>

#### 録画の開始時刻

録画行の開始時刻を、実開始として読んではいけない。watcher が入れるのはチューナーを開いた時刻そのままなので、構造的に「予定 − 15 秒」になる。

実測では、正常終了した録画は全て `-00:00:14.99` だった。値は mirakc の record の開始時刻である。

開始遅延の猶予（`reconciler.start_delay_grace`）は、この前提に乗っている。予定に猶予を足した時刻を過ぎても開始時刻が無ければ、mirakc 側の異常とみなす検出器であって、実開始のずれを測る道具ではない。

<details><summary>根拠</summary>

- 実開始として読んではいけない列: `recordings.started_at`
- 開始時刻の列の略称: `started_at`
- 開始時刻の出どころ: mirakc の `record.Recording.StartTime`
- 猶予の設定: `reconciler.start_delay_grace`

</details>

### onair tracker は採らない --- 観測は継続受信の副産物としてのみ採る

onair tracker は採らない。多重化波ごとにチューナーを恒久的に専有する単価を払って、得られるのは表示ラベルだけで、同じ単価で厳密に優れた買い物がある。観測は、他の目的で既に継続受信している構成の副産物としてのみ採る。

開始まで追従させる、あるいは「今放送中」を放送波から得るには、mirakc の `onair-program-trackers` が要る。チューナー本数の問題は、採らない理由にならない。理由は、同じ単価で厳密に優れた買い物があることである。

#### 恒久的なチューナーの単価

「今」の事実（EIT[p/f]）は放送波の中にしかなく、外部の番組表は予定しか配らない。読むには、多重化波 1 本あたりチューナー 1 本を恒久的に払う必要がある。この単価は、総本数に依らない。

`onair-program-trackers.local` は、この単価を払って、表示ラベルだけを、サービス単位の直列ポーリングで返す。専用のチューナーは他と共有されない。実測では、tune の TTFB が約 2.1 秒（recdvb + PX-S1UD / GR）で、1 サービスに約 7 秒かかる。実運用の 19 サービス構成では 1 周 135 秒になり、mirakc が想定する 60 秒周期に収まらない。

#### timeshift との比較

同じ単価なら、timeshift のほうが優れる。チューナーを多重化波に固定して同一波の全サービスで共有し、実イベント境界を連続で返した上に、録画再生と全録が付く。

timeshift の設定は `timeshift.recorders` である。実イベント境界は `EventStart` / `EventUpdate` / `EventEnd` である。

tracker の出力は timeshift の真部分集合で、遅延だけが大きい。チューナーが潤沢な構成でも、tracker を選ぶ理由が無い。

> **観測のために新たに恒久専有チューナーを増やさない。観測は、他の目的（timeshift / 全録）で既にその多重化波を継続受信している構成の副産物としてのみ採る。**

#### remote tracker と将来の timeshift

remote tracker も使えない。GR は network_id が地域ごとに別なので、他サイトの観測は、こちらのサービスについて何も言わない。全国共通の BS/CS を配れる方向には受信設備が無い。onair はサイトローカルな概念で、全国で共有できる 1 つの観測にはならない。

将来 timeshift を入れるなら、観測は追加コスト 0 で付いてくる。ただし mirakc は timeshift の観測を `/api/onair` に結線していないので、そこは上流に足す話になる。採らない側の結果は、「いま放送中」を予定を根拠にして出し、それを画面で明示することである（[frontend/live.md](../frontend/live.md)「いま放送中」は予定であって観測ではない）。

<details><summary>根拠</summary>

- tracker の設定: `onair-program-trackers` / `onair-program-trackers.local`（`uses.tuner` は専用で他と共有されない）
- 継続受信で観測を得る設定: `timeshift.recorders`
- timeshift の観測の結線先: `/api/onair`（mirakc は結線していない）

</details>

#### 放送境界の conformance

mirakc の放送境界の挙動は、正常系とは別コンテナで、4 つの病態として測定している。判定は mirakc の実際の record と SSE の結果を機械判定するもので、Rokuban の期待値は実装しない。

測定は `internal/mirakc/conformance` が行い、対象は `mirakc 4.0.0-dev.0` 相当の pin である。テストログにも、イベント ID と録画開始時刻・失敗理由を残す。

| ケース | 測定している挙動 |
|---|---|
| 前番組延長 | present が別イベントで、長さ未定の間 |
| `running_status=2` | 予約対象が present だが「数秒後に開始」 |
| present / following | present は前番組、following が予約対象 |
| event_id 振り直し | 予約対象が消え、同じ時間帯に別イベントが現れる |

最初の 3 ケースでは、record のイベント ID は対象で、録画開始時刻は対象の予定より早い。前番組延長では、今回の観測は数秒から十数秒だった。present / following では、録画パイプラインが対象の予定より早く始まり、今回の観測は数秒から十数秒だった。event_id の振り直しでは、`recording.failed` にはならず、予約対象のイベント ID の record が finished まで残る。置換されたイベント ID は録らない。

予約した番組と録った内容の同一性は、録画の状態と event_id では決まらない。同じ event_id のまま別の番組に差し替わっても、record は finished で、event_id も予約のままだった。番組名が変わるのは、チューナーを開く前（予定の 30 秒前）に EIT の名前が変わったときだけだった。そのため名前だけの変更と差し替えを区別できない。名前が同じ差し替えと、チューナーを開いた後（予定の 10 秒前と開始直後）の改名は、record の番組名に現れない。したがって完了の判定に番組名の一致を足さない。

同一性の測定でも、放送中の event_id の振り直しを測った。上の 4 病態とは条件が 2 つ違う。EIT の版を進めることと、振り直した後も予約した番組の内容が流れ続けることである。この条件では結果は試行ごとに変わり、17 回中 13 回は `need-rescheduling` で失敗して何も残らず、4 回は finished で内容を全部録った。

未解決: 4 病態のフィクスチャは EIT の版（`version_number`）を進めないので、録画中の EIT の更新は録画のフィルタに届かない。4 病態のフィクスチャのまま版を進めて測り直すと、event_id 振り直しは finished で終わらず、2 回の試行で failed と録画中のままが 1 回ずつだった。上の 4 病態の結果は、録画を始めた時点の EIT だけで決まった値として読む。

ARIB TR-B14 の「開始判定は following の `start_time` を使う」という解釈そのものは、このテストの範囲では規格根拠を確認していない（未検証）。上の結果は `mirakc 4.0.0-dev.0` 相当の pin に対する mirakc の観測であり、規格解釈の根拠としては扱わない。

<details><summary>根拠</summary>

- 測定対象の pin: `mirakc 4.0.0-dev.0`
- 放送境界の 4 病態を測る conformance: `internal/mirakc/conformance/pathology/{preceding,runningstatus,following,eventidreset}`
- 前番組延長の長さ未定: `duration=0xFFFFFF`
- 判定に使う値: `event_id` / `recording.startTime` / `startAt`
- 内容のずれの判定: `internal/mirakc/conformance/pathology/startshift` の `TestStartShift`。ケースは `fixture.ShiftCases`
- 内容の真値: 映像 PID に流す内容の印（前番組・予約対象・次番組と、予定の開始からの相対時刻）
- 版を進めるのは内容のずれと同一性のケースだけ: `fixture.Run` の `eitVersion`
- 同一性の判定: `internal/mirakc/conformance/pathology/identity` の `TestContentIdentity`。ケースは `fixture.IdentityCases`
- 比べた番組名: 予約を作ったときの `schedule.program.name` と、録画が終わったときの `record.program.name`
- 改名した時刻: `identity-renamed`（予定の 30 秒前）、`identity-renamed-after-tuner-open`（10 秒前）、`identity-substituted-renamed-at-start`（開始直後）
- 同一性の測定での event_id 振り直し: `identity-event-id-replaced`。録画中のまま終わらない結果も、失敗にはせずログに残す

</details>

### Records API

録画物は HTTP で取り出せるので、エッジとサーバーの間に共有ファイルシステムが要らない。

<details><summary>根拠</summary>

- 取り出し: `GET /api/recording/records/{id}/stream`

</details>

### SSE 再送

mirakc のイベント配信は、接続時に既存の全 record の保存イベントを再送する。watcher が落ちていた間のイベントを取りこぼしても、再接続すれば現状と突き合わせて回復できる。実質は at-least-once と状態同期である。

この再送と、同一 record への保存イベントの複数回配信は、`mirakc 4.0.0-dev.0` 相当の pin に対して conformance が判定している。他のバージョンでは未判定である。

<details><summary>根拠</summary>

- イベント配信: `/events` SSE。再送されるのは既存全 record の `recording.record-saved`
- 保存イベントの略称: `record-saved`
- 判定している conformance: `internal/mirakc/conformance`
- 接続時の再送: `internal/mirakc/conformance/recordlifecycle` の `TestRecordLifecycle/RecordSavedResentOnConnect`
- 同一 record への複数回配信: `internal/mirakc/conformance/recordlifecycle` の `TestRecordLifecycle/RecordSavedFiresMultipleTimes`

</details>

### 供給元に要求する契約

録画を委ねる先が mirakc でなくても、Rokuban が前提にする性質は同じである。次の性質を満たす供給元なら、予約・転送・削除の共通層を変えずに差し替えられる。

| 性質 | 供給元に要求すること | 欠けたとき |
|---|---|---|
| 予約 | 番組 ID 単位で登録・取得・削除でき、同じ番組の二重登録を拒む。予約は供給元が永続化する | 二重に録画するか、Rokuban が落ちている間の録画が走らない |
| 保存先 | 予約で指定した保存先を、予約の取得と一覧でそのまま返す | 録画物の名前を Rokuban が決められない |
| 録画の状態 | 録画ごとに状態・長さ・形式・SHA-256 を返す | 取り込みの完了と失敗を判定できない |
| 形式 | 完了後の形式の値から、原本の形式が一つに決まる | 取り込みを転送前に拒み、録画はエッジに残る |
| 途中からの取得 | 録画中も完了後も、指定した位置からの続きを返す | 接続が切れるたびに最初から転送し直す |
| 長さ | 完了後は転送せずに長さを返す。録画中は不明と返してよい | 転送した長さを照合できず、照合なしでコミットする |
| SHA-256 | 完了後に内容の SHA-256 を返す。計算が遅れてもよい | 待ちの期限を過ぎると、ハッシュの照合を飛ばしてコミットする |
| 削除 | Rokuban が取り込みを終えて消すまで、録画物を残す | 取り込む前に原本を失う |
| イベント | 保存のたびに通知し、接続時に既存の録画の保存を再送する | 定期の突き合わせまで取り込みが遅れる |
| チューナー | ライブの接続を閉じたら解放し、録画を優先する | 録画がチューナーを取れずに失敗する |
| 番組表 | サービス・番組・チューナーの一覧を返す | 予約の対象とチューナーの状況が古くなる |

イベントはヒントであり、取りこぼしても状態の取得で回復する（不変条件 5）。供給元のイベントに完了の権威を持たせない。

ここでの判定は `mirakc 4.0.0-dev.0` 相当の pin に対するもので、nightly だけの挙動は契約に含めない。完了後の形式の値は、原本の形式に解決できることまで conformance で判定する。

番号付きリリースはこの契約を満たさない。3.4.97 は予約・番組表・同じサービスのチューナー共有を満たすが、録画の状態・長さ・SHA-256・途中からの取得・削除・保存イベントを返す Records API が無い。取り込みが成り立たないので、リリースへ移す案も、リリースの録画ファイルをエッジで読み出す別の口を足す案も採らない。後者は外部 API 以外で録画を取得しないこと（不変条件 2）に反する。チューナー API だけの Mirakurun 互換の基盤に録画の機能を足す案も、上の表の予約・状態・削除・イベントを rokuban 側で作り直すことになるので採らない。

<details><summary>根拠</summary>

- リリースの判定: 3.4.97（2026-12-18 のビルド）に `ROKUBAN_CONFORMANCE_MIRAKC_RELEASE_CONFIG=1` で conformance を回した
- リリースで通ったチューナーの判定: `liverelease.TestLiveStreamSameServiceSharesTuner`
- リリースで通った予約の判定: `TestRecordLifecycle` の `ContentPathRoundTrip` / `DuplicateCreateRejected` / `DeleteMissingScheduleNotFound`
- Records API が無いこと: リリースの `/api/docs` に `/recording/records` 以下の 3 経路が無く、`GET /api/recording/records` が 404
- リリースの予約の違い: `options.contentPath` が必須。rokuban は常に送るので影響しない
- 測る手順と判断し直す条件: [testing.md](../runbook/testing.md)「番号付きリリースの適合を測る」

</details>

#### ポートはまだ切り出さない

第二の供給元が決まるまで、供給元との境界を interface として切り出さない。MMT/TLV の基盤が mirakc 自身か別の実装かは未決であり、使われない境界は形を誤って固定する（不変条件 11）。切り出すのは、第二の供給元が open issue になってからにする。

それまでは、mirakc の型を読んでよいパッケージを lint で固定する。予約の同期、録画の観測、取り込み、番組表とチューナーの同期、ライブ配信、メトリクスの一部、組み立てだけが読める。それ以外のパッケージが新たに mirakc の型を読むと lint が落ちる。

共通層のテストは、同じ API を返す fake の供給元に差し替えて、状態遷移と再取得を確かめる。原本の形式を足すだけなら、fake が TS 以外のバイト列を返せば足り、供給元のポートは要らない。

<details><summary>根拠</summary>

- 境界の lint: `.golangci.yml` の depguard 規則 `mirakc-supplier-boundary`
- fake の供給元: `internal/mirakc/mirakctest`
- 予約の二重登録: `recordlifecycle.TestRecordLifecycle/DuplicateCreateRejected`
- 存在しない予約の削除: `recordlifecycle.TestRecordLifecycle/DeleteMissingScheduleNotFound`
- 保存先: `recordlifecycle.TestRecordLifecycle/ContentPathRoundTrip`
- 録画中の状態・Range・HEAD: `recordlifecycle.TestRecordLifecycle/RecordingInProgress`
- 完了後の長さ・SHA-256・形式・Range・削除: `recordlifecycle.TestRecordLifecycle/CompletedRecordStreamAndDelete`
- プロセスをまたぐ途中からの取得: `ingestresume.TestIngestResumesAcrossProcessesDuringRecording`
- イベントの複数回配信: `recordlifecycle.TestRecordLifecycle/RecordSavedFiresMultipleTimes`
- 接続時の再送: `recordlifecycle.TestRecordLifecycle/RecordSavedResentOnConnect`
- 予約の削除で録画が止まる: `liverelease.TestDeleteRecordingScheduleStopsRecorder`
- チューナーの解放: `liverelease.TestLiveStreamReleaseUnderRecording`
- 同じサービスのチューナーの共有: `liverelease.TestLiveStreamSameServiceSharesTuner`
- 取得の判定の詳細: [ingest-retry.md](ingest-retry.md)「Range と HEAD の前提」

</details>
