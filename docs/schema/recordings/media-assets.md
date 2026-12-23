> [docs/schema.md](../../schema.md)（索引）の分割本文。節番号は分割前のまま（§6）。索引から辿る。

## 6. media_assets — メディアアセット（永続資産）

**メディアアセットの行の存在が「公開済み」の定義である**（ストレージ契約ルール 3）。録画に紐づくファイルの記録で、物理削除の後も行は消さずに残す。

```sql
CREATE TABLE media_assets (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    recording_id bigint NOT NULL REFERENCES recordings (id),
    kind         text   NOT NULL CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs', 'subtitle')),
    profile      text,                -- kind = 'encoded' / 'subtitle' のみ: エンコードプロファイル名
    CHECK ((kind IN ('encoded', 'subtitle')) = (profile IS NOT NULL)),
    size_bytes   bigint NOT NULL,
    content_revision bigint NOT NULL DEFAULT 0, -- 内容を差し替える書き手が進め、検査記録の照合に使う、この DB の中だけの値。catalog 文書には出さない
    sha256       bytea,                -- 作り手が公開の transaction で書く内容の SHA-256。in-place 登録の行は NULL。コピー数によらず 1 回だけ持つ
    derived_generation bigint NOT NULL DEFAULT 0, -- 派生物のパスに最後に採った世代。original は 0
    CHECK ((kind <> 'original' OR derived_generation = 0) AND derived_generation >= 0),
    CHECK (sha256 IS NULL OR octet_length(sha256) = 32),
    ingest_generation bigint,         -- kind = 'original' のみ: 原本にした temp の世代
    CHECK (ingest_generation IS NULL OR ingest_generation > 0),
    CHECK (kind = 'original' OR ingest_generation IS NULL),

    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),

    -- 1 録画につき original / thumbnail / seek_tiles / thumb_sm / thumb_xs は 1 つ、encoded と subtitle はプロファイルごとに 1 つ
    -- recording_id で引く読み手はこの索引の先頭列で引ける。単列の索引は重複になるので張らない
    UNIQUE NULLS NOT DISTINCT (recording_id, kind, profile)
);
```

`media_assets` は論理資産の識別子、録画との関係、サイズ、SHA-256 を持つ。物理パスとライフサイクルは `media_asset_copies` だけに置き、コピー数によらずサイズと SHA-256 は論理資産に 1 つだけ持つ。`media_assets.rel_path` / `state` / `deleted_at` を消した後は、コピーの無い論理資産に物理パスを復元する元が残らない。そのため列を消す migration は、コピーの無い論理資産が残っていれば失敗する。巻き戻すときは、現行世代のコピー 1 つを旧列へ写す。旧列は論理資産ごとに 1 つのパスと状態しか持てないので、現行世代のコピーが無い資産と `pending` のコピーは拒否する。

### media_asset_copies — 物理ファイルごとのコピー

論理資産の物理ファイルは、置き場と世代ごとに 1 行のコピーとして持つ。

```sql
CREATE TABLE media_asset_copies (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    media_asset_id bigint NOT NULL REFERENCES media_assets (id) ON DELETE NO ACTION,
    store          text   NOT NULL CHECK (store ~ '^[a-z0-9-]+$'),
    rel_path       text   NOT NULL,
    generation     bigint NOT NULL, -- この物理ファイルの世代。INSERT 後は不変
    state          text   NOT NULL CHECK (state IN ('pending', 'active', 'deleting', 'deleted')),
    created_at     timestamptz NOT NULL DEFAULT now(),
    deleted_at     timestamptz
);

CREATE INDEX ON media_asset_copies (media_asset_id);
CREATE INDEX ON media_asset_copies (media_asset_id, store) WHERE state = 'active';
CREATE UNIQUE INDEX ON media_asset_copies (store, rel_path);
CREATE UNIQUE INDEX ON media_asset_copies (media_asset_id, store, generation) WHERE state <> 'deleted';

CREATE TABLE missing_media_assets (
    media_asset_copy_id bigint PRIMARY KEY REFERENCES media_asset_copies (id) ON DELETE CASCADE,
    first_seen           timestamptz NOT NULL DEFAULT now()
);
```

`media_asset_copies` の 1 行は物理ファイル 1 つを表す。`generation` はファイルの内容世代で、INSERT 時に書いた後は更新しない。original は 0、派生物は `media_assets.derived_generation` と同じ世代のコピーを現行とする。

`media_asset_copy_transfer_progress.writer_generation` は転送 temp の書き手の世代で、コピーの内容世代とは独立する。きれいな引き継ぎでは値を保ち、それ以外では進める。列名は ingest で同じ意味を持つ `recording_ingest_checkpoints.writer_generation` にそろえる。

同じ論理資産・同じ置き場に世代違いの行が並ぶので、一意の鍵は 2 つある。`(store, rel_path)` は tombstone を含めてパスを 1 行に絞り、削除したパスの再利用を防ぐ。古い削除 Work が、同じパスに後から公開されたファイルを unlink しないためである。`(media_asset_id, store, generation) WHERE state <> 'deleted'` は、同じ置き場・同じ世代の生きたコピーを 1 行に絞る。後者が無いと、配信が選ぶコピーが決まらない。後から足すと溜まった違反を掃除する移行が要るので、最初から置く。tombstone の `rel_path` は、catalog 復元で原パスが別の行に使われていたときに、予約用の合成パスになることがある。物理パスではない。

配信・一覧・派生物の有無を調べる読み手は `active_media_asset_copies` または `preferred_active_media_asset_copy` を使う。両者は active かつ現行世代のコピーだけを返す。CM 検出と TS 解析は original だけを読むので、世代の述語は要らない。削除・棚卸し・rescue・パス名前空間の検査は古い世代も含む全物理行を読む。

`missing_media_assets` の行は、走査が観測できなかった物理コピーの ID を主キーに持つ。コピーのパス・置き場・論理資産はコピー表から引く。同じ論理資産に複数の世代や置き場があっても、観測できなかったコピーを個別に記録でき、コピーが削除されると観測も cascade で消える。

### 字幕の行と取り込みの queue

字幕はエンコード版に付く別の派生物で、古くなった字幕は view が、未確認の既存ファイルは queue の表が表す。

`kind = 'subtitle'` は encoded の版に付く WebVTT である。`profile` は元の encoded と同じで、`derived_generation` が encoded と同じ行だけが現行で、配信と一覧は view `current_subtitle_assets` を引く。寿命は[字幕サイドカーの扱い](../../storage/subtitles.md)にある。

```sql
CREATE VIEW current_subtitle_assets AS
SELECT s.id, s.recording_id, s.profile
FROM media_assets s
JOIN media_assets e
  ON e.recording_id = s.recording_id AND e.kind = 'encoded' AND e.profile = s.profile
 AND e.derived_generation = s.derived_generation
WHERE s.kind = 'subtitle';

CREATE VIEW obsolete_subtitle_assets AS
SELECT s.id AS asset_id, s.recording_id
FROM media_assets s
JOIN media_assets e
  ON e.recording_id = s.recording_id AND e.kind = 'encoded' AND e.profile = s.profile
WHERE s.kind = 'subtitle'
  AND (e.derived_generation > s.derived_generation
       OR NOT EXISTS (SELECT 1 FROM media_asset_copies c
                      WHERE c.media_asset_id = e.id AND c.state <> 'deleted'));

CREATE TABLE subtitle_sidecar_backfill (
    media_asset_copy_id bigint PRIMARY KEY REFERENCES media_asset_copies (id) ON DELETE CASCADE
);
```

`subtitle_sidecar_backfill` の行は、隣の `.vtt` をまだ調べていない encoded のコピーを表す。調べ終えたら行を消す。

### media_asset_transfer_objects — 転送が作成したキー

転送中に新しく作った派生物だけを安全に回収できるよう、作成者の記録を持つ。

```sql
CREATE TABLE media_asset_transfer_objects (
    copy_id    bigint NOT NULL REFERENCES media_asset_copies (id) ON DELETE CASCADE,
    rel_path   text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (copy_id, rel_path)
);
```

行は、`pending` な派生物のコピーの転送が新規作成したキーの所有記録である。転送が `active` になったとき、または `pending` のコピーを回収したときに消す。行の無いキーは転送の所有物とみなさず、回収時も消さない。

未解決: `Store.Put` の成功後、所有記録を commit する前にプロセスが止まるか、所有記録の書き込みがエラーになると、そのキーは未記録のまま残り、回収されない。内容だけを見て他の書き手のキーと区別することはしない。

書き手は論理資産とコピー行を同じ tx で作り、列を消す migration はコピーの無い論理資産が残っていれば止まる。`store` が空のコピー行は CHECK が拒む（不変条件 10）。worker は起動時に、コピーの無い論理資産が 1 件でもあるか、範囲が空の `delete_reconcile` のブレーカーの行が 1 件でもあれば、起動を拒む。`orphan_files` / `storage_sync` の `store` と `recording_ingest_progress.temp_store` もコピー表と同じ CHECK を持ち、既定値は無い。空文字が残る DB は migration が拒む。

`storage adopt <store-name>` はコピー行を作らない。範囲が空の `delete_reconcile` のブレーカーを指定した置き場へ移す。ブレーカーの `scope` は site も表すため、置き場名の CHECK は適用しない。削除の停止を黙って解除しないため、範囲が空なら worker の起動を拒み、adopt で指定した置き場へ停止を引き継ぐ。実行の順序は [runbook/setup.md](../../runbook/setup.md) の「置き場の目印」にある。

観測行の一意性は置き場を含む複合キーで決める。`orphan_files(rel_path)` と `storage_sync(root)` の単一列の一意キーは無い。同じパスや root を別の置き場でも観測できるようにするためである。置き場を指定しない INSERT は NOT NULL 制約が拒み、旧 worker との互換性は持たない。

### 世代と書き手

派生物の世代は、論理行のカウンターとコピーごとの値の 2 つで持つ。公開と登録の書き手が守る規則を、ここにまとめる。

`derived_generation` は派生物の次回採番に使う論理カウンターで、現行のコピーを決める値でもある。原本は世代 0 に固定する。原本を NULL にすると現行コピーの述語に COALESCE が残り、COALESCE を書き忘れた述語では NULL の原本のコピーが見えなくなる。派生物の世代は削除済みの行を再生成するときも進め、減らさない。

派生物の公開は、世代が現行以上のときだけ論理行を更新する。同じ世代の再試行は通り、低い世代は 0 行になって公開が失敗する。低い世代を通して `derived_generation` が下がると、上の世代のコピーは `generation < derived_generation` の旧世代に入らないので削除されず、現行でもなくなるので配信から見えなくなる。配置先に現行世代のコピーが無いときも、カウンターは論理行から読み、書き手の置き場のコピーを根拠にしない。

コピーの `generation` は、移行が既存のコピーのパスから読んで埋める（original と印の無いパスは 0）。論理カウンターは移行では触らない。旧版の in-place 登録は世代の印付きのパスでもカウンターを 0 にしたので、移行の直後はコピーの世代がカウンターを上回り、現行にも旧世代にも入らない資産がありうる。

旧版からの更新では、最初の段階の `storage adopt` がそのカウンターを引き上げる。その後に列を消す migration を含む版へ進む手順は [runbook/setup.md](../../runbook/setup.md) にある。いまの `storage adopt` は世代を再照合しない。adopt はデプロイのたびに走る。全コピーの最大世代へ引き上げると、一度も現行にならなかった `pending` や回収済みの `deleted` の世代まで数えてしまい、現行のコピーが配信から見えなくなる。

uncut の再生成パスは `.u{n}` にする。単調な `derived_generation` を uncut にも適用すると、再生成したパスに世代の印が要る。`.g{n}` は[カット版かどうか](../../configuration/cut.md)を表す印なので、uncut に使うとカット版と見分けられない。世代が正かどうかでカット版かどうかを決める案は、uncut の tombstone を再生成した行をカット版と誤判定する。

行を INSERT するのは worker（ingest / encode / thumbnail ジョブ）と in-place 登録（rescue / EPGStation 取り込み）で、衝突時は冪等に書く。物理コピーの状態はコピー行だけで遷移し、削除済みの行も消さない（tombstone）。ドロップ統計と元サイズは、原本コピーの削除後も UI で見られる。

S3 の置き場への公開は、PUT の前に `pending` のコピー行を新しい世代で commit する。`pending` は現行にも旧世代にも入らず、読み手には見えない。論理行が無い初回の公開だけは、予約する世代で論理行を先に作る。この時点では現行のコピーが無いので、読み手はこの資産を公開済みと見ない。PUT の後、公開の transaction が `pending` を `active` にし、`created_at` を公開の時刻に書き換えて、SHA-256 を論理行へ書く。overlap は現行世代の最初のコピー行の `created_at` から数えるので、予約の時刻のままだと encode の所要時間の分だけ猶予が縮む。置き換えでは旧世代の行に触れず、削除 reconcile が overlap の後に消す。

公開されないまま猶予（`cleanup.orphan_age`）を過ぎた `pending` は、削除 reconcile が行をロックして S3 のキーを消し、`deleted` にする。`deleting` を経由させない。経由させると、削除の述語に当たらない行として `active` に戻される。encode は、回収済みを含む既存のどのコピーより大きい世代だけを予約する。

#### in-place 登録

in-place 登録は、パスの状態と世代、録画の状態を確かめてから資産を公開する。

論理資産が既にあるときは、次の 3 つを満たす場合だけ通す。この置き場に生きたコピー（`active` / `deleting` / `pending`）が無い。パスの世代が `derived_generation` と等しい。録画がごみ箱にない。満たさなければ `ErrConflict` で拒否し、論理資産が無ければ新規に登録する。パスの世代が古いファイルを受け付けると、登録したファイル自体が旧世代として overlap の後に消える。新しいファイルを受け付けると、そのコピーは現行にも旧世代にもならず、配信も削除もされない。論理行の世代は in-place 登録では動かさない。生きたコピーがある置き場へ足すと、配信が選ぶ行が決まらない。

同じパスの `active` な行が既にあれば、何も変えずに通す。`deleting` / `pending` / tombstone は拒否する。削除済みのファイルを戻すときは、移動または改名すると新しいパスで登録できる。全体一意索引が状態を問わず 1 パス 1 行に保つ。

パスの行の検査は方言に依らないので、[ロック後の判断](../../data/store-contracts.md#ロック後の判断)のとおり各方言が同じ関数を呼ぶ。論理資産の 3 条件は、各方言の upsert が持つ。並行する 2 本の登録は前述の一意索引が止める。

#### 公開時に書く世代と sha256

公開の transaction で、書き手が値を確定する。世代を持つのは ingest の原本だけで、進捗行から写す。sha256 は ingest・encode・サムネイル・シークタイルの作り手が書く。

ingest が公開する原本には、同じトランザクションで進捗行の `temp_generation` を写す。移行前からある原本では NULL のままで、読み手は 0 として扱う。原本の行が世代を持つのは、再生の URL とキャッシュの鍵に使い、commit の後も録画中と同じ値を保つためである。他の種別には持たせない。

`sha256` は、作り手（ingest・encode・サムネイル・シークタイル）が公開の transaction で書く。転送が最初に読んだコピーの値を正とすると、それより前に化けたファイルの値が正として残り、以後の照合で見つけられないためである。置き換えでは、新しい世代の値に書き換える。in-place 登録の行は NULL のままにする。大きな原本を読み直す費用を避けるためで、値は後の転送が観測として埋める。値のある行では、転送は照合だけを行い、上書きしない。`sha256` はコピー単位には複製しない。

#### 削除の入口と不在の記録

物理削除の対象になるアセットは削除 reconcile が集める。実体ファイルの不在は削除ではなく、衛星表に記録する。

物理削除に至るアセットの 4 ソースと公開前孤児の回収は、1 本の削除 reconcile ループに集約し、一括削除サーキットブレーカーをループ全体に 1 つかける。アセットのソースは、ごみ箱の猶予超過、原本の保持を派生物の完備までとした録画の原本、ユーザーが外したエンコード結果、overlap を過ぎた旧世代コピーである。

実体ファイルの不在は、メディアアセットを指す衛星表が持つ。行の存在が、直前の走査で active なのに実体ファイルを観測できなかったという主張で、「観測できた」を表す行は作らない（不変条件 10）。書き手は削除 reconcile で、記録を書く worker ではないので、本体の列にしない（不変条件 13）。パスと種別は複製せず、読み出しで JOIN する（不変条件 9）。この表を根拠にメディアアセットを自動で消す経路は無い。判定基準と 2 つの安全弁（エイジング / 全損シグネチャ）は、[storage/missing-assets.md](../../storage/missing-assets.md)が権威である。

<details><summary>根拠</summary>

- コピーの tombstone の列: `media_asset_copies.state`、`media_asset_copies.deleted_at`
- ドロップ統計: `drop_stats`
- 原本の保持を派生物の完備までとした設定: `until_encoded`
- 実体ファイルの不在を持つ衛星表: `missing_media_assets`（物理コピー ID を PK かつ FK に取り、`ON DELETE CASCADE`）
- 複製しない列: コピーの `rel_path` と論理資産の `kind`
- 走査時の状態: `media_asset_copies.state = 'active'`
- 移行時の世代同期: `TestMediaAssetCopiesMigrationBackfillsCopiesAndGenerations`
- 観測行・進捗行の名前制約: `TestStorageStoreNames`
- 空文字を持つ DB の移行拒否: `TestStorageStoreNamesMigrationRefusesUnassignedRows`
- 置き場ごとの観測の一意性: `TestMediaStoreContract` の `storage observations are scoped by store and root`
- 置き場ごとの孤児記録の一意性: `TestMediaStoreContract` の `orphan paths are scoped by store`
- worker 起動時のコピー必須検査: `TestAdoptUnassignedStoreRows`
- adopt のブレーカー割り当て: `TestAdoptUnassignedStoreRowsAssignsLegacyDeleteReconcileBreaker`
- adopt が派生世代を変えないこと: `TestAdoptUnassignedStoreRowsKeepsDerivedGenerationCurrent`
- 列削除の拒否: `TestDropMediaAssetCopyColumnsRefusesUnadoptedAssets`
- 巻き戻しの代表コピー: `TestDropMediaAssetCopyColumnsDownRestoresRepresentativeCopy`
- 巻き戻しの拒否: `TestDropMediaAssetCopyColumnsDownRefusesUnrepresentableState`
- in-place の tombstone パス拒否: `RunMediaPublish` の `in-place registration rejects a tombstoned path until it is renamed`
- in-place のパスの行の検査を各方言が同じ関数で行うこと: `store.PlanInPlaceRegistration`（表テストは `TestPlanInPlaceRegistrationRejectsEachRule`）
- tombstone パスへの insert 拒否: `TestMediaAssetCopiesRejectNewRowAtTombstonedPath`

</details>

### media_asset_cuts — カット版が実際に適用した区間

**カット版が実際に適用した区間は、チャプターが後から直せるので現在のチャプターから再計算できず、二度と再取得できない事実である**（不変条件 9）。行が無いことは、カット版ではないことを表す。

チャプターはユーザーが後から直せるので、現在のタイムラインから再計算すると、そのファイルがどう作られたかを復元できない。この表があることで、現在のタイムラインと突き合わせて「編集前の内容です」を判定できる。

```sql
CREATE TABLE media_asset_cuts (
    media_asset_id bigint PRIMARY KEY REFERENCES media_assets (id) ON DELETE NO ACTION,
    keep_ranges    int8multirange NOT NULL CHECK (NOT isempty(keep_ranges))
);
```

主キーがメディアアセットの ID なのは、行の寿命が派生物の行と同時だからである（不変条件 12）。録画の行と同時に生まれて同時に死ぬのは、メディアアセットの側である。書き手も encode worker の 1 人で、同じトランザクションでパスと一緒に書くので、本体の列にしない（不変条件 13）。

残す区間は、原本の最初の映像フレームを 0 とするミリ秒の半開区間である（チャプターの区間と同じ単位）。境界はフレーム境界へ量子化済みである。空はカット版を作れないことを意味するので、CHECK で表現不可能にする（不変条件 10）。

値は JLSE のフレーム番号（最初の映像フレームが 0）から作る。ただし当てる側は、入力の最早 start_time を 0 とする秒として使う。カット版の切り出しとプレイヤーの現在時刻がそうである。放送 TS は音声が映像より先に始まるので、2 つの原点はその開始差だけずれる（大きさは未測定）。

行の不在は「カット版ではない」を表す（カットしないエンコード結果。不変条件 10）。API はこの不在を、エンコード結果の cut の偽に写す。「cut = false」を表す列をメディアアセットに足すと、2 つの主張が片方だけ古くなる。

<details><summary>根拠</summary>

- カットするプロファイル: `cut: true`
- 主キー: `media_asset_id`
- 同時に書くコピーのパス: `media_asset_copies.rel_path`、書き手 `EncodeWorker`
- 残す区間: `keep_ranges`、同じ単位の表 `recording_chapter_spans`
- カット版の切り出し: `internal/ffargs/cut.go`、プレイヤーの時刻: `currentTime`
- API への写し方: `encodedAssets[].cut`
- 足さない列: `cut = false`

</details>

### media_asset_thumbnail_seeks — サムネイルの抽出位置

**サムネイルの抽出位置は、そのファイルを実際に切り出した位置という事実である**（不変条件 9）。画像から取り直せず、書き手は thumbnail worker だけなので、衛星表に置く。位置が不明なものは、行が無いことで表す。

サムネイルの JPEG の内容から抽出時刻は取り直せない。書き手が thumbnail worker だけなので、本体の列にせず、同じトランザクションでアセットを INSERT / UPDATE する衛星表に置く（不変条件 12 / 13）。

```sql
CREATE TABLE media_asset_thumbnail_seeks (
    media_asset_id bigint PRIMARY KEY REFERENCES media_assets (id) ON DELETE NO ACTION,
    seek_ms        bigint NOT NULL CHECK (seek_ms >= 0)
);
```

抽出位置は、チャプターの区間やカット版の残す区間と同じ、原本の時間軸のミリ秒である。サムネイルを作るたび、必ず 1 行書く。行の不在は、この表より前に作られ位置が不明なサムネイルだけを意味する。不明は行の不在で表し、NULL の列は使わない（不変条件 10）。

主キーと FK がメディアアセットを指すのは、行の寿命がサムネイルのアセットと同時だからである。カタログ export / rescue では運ばない。失われた位置は、チャプターがある録画なら、次の reconcile pass で選び直せる。

<details><summary>根拠</summary>

- 抽出位置の列: `seek_ms`
- 同じ時間軸の列: `recording_chapter_spans` / `media_asset_cuts.keep_ranges`

</details>

### media_asset_thumb_sm_sources — 小さいサムネイルの元の本体の世代

**小さいサムネイル（thumb_sm と thumb_xs）が、どの世代の本体サムネイルから作られたかは、そのファイルを作った時点の事実である**（不変条件 9）。本体の現行の世代と一致するかで「同じコマか」を判定する。

```sql
CREATE TABLE media_asset_thumb_sm_sources (
    media_asset_id    bigint PRIMARY KEY REFERENCES media_assets (id),
    source_generation bigint NOT NULL CHECK (source_generation >= 0)
);
```

書き手は小さいサムネイルの worker だけで、小さい版の論理行と同じ公開の tx で書く（不変条件 13）。表の名前は thumb_sm だけだった頃のままで、主キーが論理行の id なので thumb_xs の行も同じ表に持つ。kind ごとに表を分けると、同じ判定と公開の SQL が 2 つずつになるので分けない。`media_assets` には kind 依存の列を足さない。足すと、その列を書かない catalog の復元が CHECK に反して失敗する。catalog はこの表を運ばないので、復元した小さい版には行が無い。行が無い小さい版は配信せずに本体を返し、次の reconcile が作り直す。

本体は作り直すたびに新しい世代を予約するので、`source_generation` が本体の現行の世代と一致する小さい版は、現行の本体と同じコマである。sha256 は判定に使わない。既存の録画の本体には、sha256 が無いものがあるためである。

<details><summary>根拠</summary>

- 元の本体を示す列: `source_generation`
- 本体の現行の世代: `media_assets.derived_generation`

</details>
