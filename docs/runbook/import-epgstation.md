> [runbook.md](../runbook.md) の一部。索引から辿る。

## EPGStation からの移行（`rokuban import epgstation`）

EPGStation から Rokuban へ、ルールとライブラリ（録画ファイル）を移す。ルールは EPGStation の REST API から、ライブラリは EPGStation の DB から書き出した JSON から取り込む。

実行するコマンドは `rokuban import epgstation --rules` と `--library-json` の 2 つである。

### 移すもの・移さないもの

EPGStation からの取り込みが移すのはルールと録画ファイルだけである。予約と履歴は移さない。取り逃しにつながるのは手動予約と時刻指定ルールなので、移行の前に一覧を出して Rokuban で予約し直す。Rokuban には時刻指定予約が無いので、時刻指定のものは番組単位の予約に置き換えるしかない。

| EPGStation の情報 | 扱い | 移さないと起きること |
|---|---|---|
| ルールの検索条件 | 移す。変換できない条件は警告する（下記） | 警告の条件が抜けて、録る範囲が広がりうる |
| 時刻指定ルール | 移さない（警告） | その枠は録らない |
| ルールの BS4K の種別 | 落とす（警告）。BS4K だけのルールは無効で取り込む | BS4K の番組は録らない（Rokuban では受信できない） |
| ルールの重複排除（`avoidDuplicate`） | 移さない（警告）。重複排除は無効で取り込む | 再放送も録る |
| 手動予約（ルールの無い予約） | 移さない | **録らない**。時刻指定のものは Rokuban に代わりが無い |
| ルール予約の除外・重複の無視 | 移さない | 除外した放送も録る |
| 録画履歴（`RecordedHistory`） | 移さない（下記「履歴は移さない」） | 移行後の最初の再放送を録る |
| 録画の TS | 移す | — |
| エンコード済みのファイル | 移さない（警告） | 必要なら Rokuban でエンコードし直す |
| サムネイル | 1 件目だけ移す | — |
| ドロップログ・録画のタグ | 移さない | ドロップは Rokuban の原本の検査が採り直す（未検証: 取り込んだ原本で確かめていない） |

移さないものの多くは余分に録る側に倒れる。手動予約と時刻指定ルールだけが録らない側に倒れる。時刻指定ルールは取り込みの警告に出る。

手動予約の一覧は EPGStation の API から出せる。`ruleId` が無い予約が手動予約である。API は件数を指定しないと先頭 24 件で切るので、`limit=0`（件数の制限なし）を付ける。`isTimeSpecified` が true の予約は時刻指定で、番組単位の予約に置き換える。

```sh
curl -s 'http://localhost:8888/api/reserves?isHalfWidth=true&type=all&limit=0' \
  | jq -r '.reserves[] | select(.ruleId == null)
      | [(.startAt/1000|strflocaltime("%F %R")), .channelId, .isTimeSpecified, .name] | @tsv'
```

移行の間 EPGStation と Rokuban の両方が同じチューナーで録ると、互いに見えない消費者になって録画を奪い合う。取り込んだルールは EPGStation での有効・無効を引き継ぎ、有効なものは Rokuban の次の ruler のパスで予約を作り始める。そのため、手動予約の一覧を出してから `--rules` を流し、流したらすぐに EPGStation を止める。

<details><summary>根拠</summary>

- 確認した EPGStation の版: `l3tnun/EPGStation` の 3.0.0-beta4。エンティティは `src/db/entities/{Rule,Reserve,RecordedHistory,Recorded,VideoFile,DropLogFile,RecordedTag,Thumbnail}.ts`
- 手動予約の判定: `Reserve.ruleId` が null
- BS4K の種別: `RuleSearchOption.BS4K`（v3 で追加）。取り込みの回帰は `TestBuildRuleFields_BS4K` と `TestListRules_DecodesBS4K`
- 予約一覧の件数: `api.yml` の `limit` の既定が 24。`DBUtil.resolvePagination` では 0 が「件数の制限なし」
- 時刻指定予約が無いこと: [参照](../recording/reference.md)「時刻指定予約」
- 有効・無効の引き継ぎ: `buildRuleFields` が `reserveOption.enable` をそのまま使う
- 見えない消費者: [容量の判定](../data/capacity.md)「これは原理的に近似であり、誤りの向きが偏っている」

</details>

### ルール（`--rules`）

EPGStation の REST API を直接叩いて取り込むので、EPGStation を起動したまま実行する。有効なルールは次の ruler のパスで予約を作り始めるので、流した後すぐに EPGStation を止める（上の「移すもの・移さないもの」）。

```sh
rokuban import epgstation --config config.yml --rules \
  --epgstation-url http://localhost:8888
```

再実行しても行は増えない。EPGStation 側のルール id を冪等キーにしているからである。

次のルールは、標準出力に警告として出る。

- ARE 非互換の正規表現を含むルール
- `%CHNAME%` 等の未対応テンプレート変数を含むルール
- 時刻指定ルール
- BS4K の種別を含むルール
- 条件が 1 つも残らなかったルール

警告が出たルールは、有効化する前に必ず内容を見る。DB で有効 / 無効の列を直接確認してもよい。

<details><summary>根拠</summary>

- 有効 / 無効の列: `rules` テーブルの `enabled`

</details>

### ライブラリ（`--library-json`）

ライブラリは、EPGStation 自身の DB から JSON を書き出して取り込む。3 段で行う。録画ディレクトリをマウントし、JSON を書き出し、取り込む。

EPGStation の REST API（`GET /api/recorded`）は実ファイルの相対パスを返さない。ファイル名はディレクトリ構成を落としたものだからである。そのため EPGStation 自身の DB（SQLite または MySQL。PostgreSQL は使えない）から直接 SELECT して JSON を書き出す。

<details><summary>根拠</summary>

- 返らない相対パスの代わりに返る値: `filename`
- ディレクトリ構成を落とす処理: `path.basename(filePath)`

</details>

#### 1. EPGStation の録画ディレクトリを rokuban の `media_dir` 配下にマウントする

録画ファイルはコピーせず、既存の録画ディレクトリを、Rokuban のメディアの置き場の下にそのまま見える位置へマウントする。マウント先は site の名前空間の配下にする。JSON のパスにはその前置を含めない。

手段は問わない（bind mount / symlink 等）。置き場は rokuban の `storage.media_dir`（`config.yml`）である。

原本は site の名前空間に属する必要がある。worker が起動時に検査する（docs/storage/contract.md §「rel_path の名前空間」）。`{site}` は `--library-json` 実行時の `config.yml` に登録した唯一の site 名で、`import epgstation` は単一 site に限る。JSON 自体に前置を含める必要はない。取り込みが相対パスへ自動で前置するからである。**マウント先は `sites/{site}/` の配下にする。**

例として、EPGStation の録画が `/opt/epgstation/recorded/` にあるとする。rokuban の `media_dir` が `/mnt/media`、site 名が `tokyo` なら、`/mnt/media/sites/tokyo/epgstation/` に bind mount する。このとき JSON の `relPath` は `epgstation/...`（マウント先からの相対パス）になる。`sites/tokyo/` は含めない。

<details><summary>根拠</summary>

- 名前空間に属する必要がある原本: `videoFiles[].type = "ts"`
- 前置を自動で付ける関数: `ImportLibrary`

</details>

#### 2. JSON を書き出す

JSON は EPGStation の DB から書き出す。SQLite と MySQL で SQL が違う。MySQL では raw 指定を省略しない。どちらの DB でも、ファイルのパスはマウントした先から見た相対パスに書き換える。

EPGStation の DB スキーマは、EPGStation の migrations で確認した。テーブル名は snake_case で、列名は camelCase のままである。

<details><summary>根拠</summary>

- スキーマの確認元: `l3tnun/EPGStation`、`src/db/migrations/{sqlite,mysql}/*-Init.ts`
- テーブル名: `recorded` / `video_file` / `thumbnail` / `channel`
- camelCase のままの列名: `channelId` / `filePath` / `recordedId`

</details>

SQLite の SQL は次の通り。JSON1 拡張が要る。SQLite 3.38 以降は標準搭載で、EPGStation がバンドルする better-sqlite3 で問題になったことはない。

```sh
sqlite3 /path/to/epgstation/data/database.db <<'SQL' > library.json
SELECT json_group_array(json_object(
  'programId', r.programId,
  'channelId', r.channelId,
  'channelType', c.channelType,
  'serviceName', c.name,
  'channel', c.channel,
  'startAt', r.startAt,
  'endAt', r.endAt,
  'name', r.name,
  'videoFiles', json(COALESCE((
    SELECT json_group_array(json_object('type', v.type, 'relPath', v.filePath))
    FROM video_file v WHERE v.recordedId = r.id
  ), '[]')),
  'thumbnails', json(COALESCE((
    SELECT json_group_array(json_object('relPath', t.filePath))
    FROM thumbnail t WHERE t.recordedId = r.id
  ), '[]'))
))
FROM recorded r
LEFT JOIN channel c ON c.id = r.channelId;
SQL
```

SQL が `programId` を積むのは、これが実際の放送の識別子で、合成した擬似 id より衝突しにくいからである。Rokuban 自身が同じ放送を録っていれば、同一の録画として扱われる。

<details><summary>根拠</summary>

- 放送の識別子を分解する関数: `internal/mirakc. SplitProgramID`

</details>

MySQL の SQL は次の通り。`JSON_ARRAYAGG` は MySQL 5.7.22+ / 8.0 で使え、MariaDB は 10.5+ が要る。古い MariaDB では動かない（未検証）ので事前に確認する。

```sh
mysql -N -B -r epgstation_db <<'SQL' > library.json
SELECT JSON_ARRAYAGG(JSON_OBJECT(
  'programId', r.programId,
  'channelId', r.channelId,
  'channelType', c.channelType,
  'serviceName', c.name,
  'channel', c.channel,
  'startAt', r.startAt,
  'endAt', r.endAt,
  'name', r.name,
  'videoFiles', COALESCE((
    SELECT JSON_ARRAYAGG(JSON_OBJECT('type', v.type, 'relPath', v.filePath))
    FROM video_file v WHERE v.recordedId = r.id
  ), JSON_ARRAY()),
  'thumbnails', COALESCE((
    SELECT JSON_ARRAYAGG(JSON_OBJECT('relPath', t.filePath))
    FROM thumbnail t WHERE t.recordedId = r.id
  ), JSON_ARRAY())
))
FROM recorded r
LEFT JOIN channel c ON c.id = r.channelId;
SQL
```

**`-r`/`--raw` は省略しない。** `mysql -B` の既定（batch）出力は `\`・タブ・改行をエスケープする。すると `JSON_OBJECT` が出す `\"` がさらに `\\"` になり、番組名にダブルクオートを含む行が 1 つでもあると JSON が正しく読めなくなる。`--raw` はこのエスケープを止める。SQLite の CLI にはこの問題がない。

`v.filePath` / `t.filePath` は、EPGStation が実際に書き込んだパスである。設定とバージョンによって、絶対パスのことも、`parentDirectoryName` からの相対パスのこともある。手順 1 でマウントした先から見た相対パスに必ず書き換える。絶対パスをそのまま貼るなら、SQL 側で `REPLACE(v.filePath, '/opt/epgstation/recorded/', 'epgstation/')` のように前段で置換しておくと楽である。

書き出される JSON の例は次の通り（1 件だけ示す）。

```json
[
  {
    "programId": 327360102415397,
    "channelId": 3273601024,
    "channelType": "GR",
    "serviceName": "○○テレビ",
    "channel": "27",
    "startAt": 1785000000000,
    "endAt": 1785001800000,
    "name": "番組名",
    "videoFiles": [
      { "type": "ts", "relPath": "epgstation/20260101/show.ts" }
    ],
    "thumbnails": [
      { "relPath": "epgstation/thumbnails/show.jpg" }
    ]
  }
]
```

<details><summary>根拠</summary>

- JSON の型: `internal/epgimport.LibraryItem` の配列

</details>

- `videoFiles[].type` は `"ts"` だけを取り込む。`"encoded"` は rokuban の encode profile 名前空間と対応が取れないため警告してスキップする
- `thumbnails` は 1 件目だけ取り込む。2 件目以降は警告してスキップする。録画 1 件につき thumbnail 1 行までしか持てないからである
- `programId` が無ければ `channelId` + `name` + `endAt` から合成識別子を作る。実際の識別子より衝突しやすいので、上の SQL の通り積んでおくのが安全である
- `channelType` / `serviceName` / `channel` を省略すると、それぞれ `GR` / `"unknown"` / `"unknown"` にフォールバックして警告する。落とさず埋めておくのが安全である（`serviceName` / `channel` はライブラリ UI にそのまま出る）

<details><summary>根拠</summary>

- thumbnail 1 行までの制約: `media_assets`

</details>

#### 3. 取り込む

書き出した JSON を指定して取り込む。再実行しても行は増えない。

```sh
rokuban import epgstation --config config.yml --library-json library.json
```

増えないのは、放送の識別子とメディアの相対パスの両方に一意制約があるからである。

既存の資産と両立しない Recorded は `ErrConflict` で拒否される。例えば、ごみ箱の録画に属する、同じパスに生きたコピーがある、同じ置き場の同じパスに tombstone がある、などが該当する。その Recorded だけを飛ばし、Warn ログと出力の `conflicts:` 件数で報告して、残りの取り込みを続ける。`tombstones:` は `conflicts:` のうち tombstone による拒否の件数である。tombstone に当たったファイルは、移動または改名して再実行すると登録できる。それ以外は原因を片付けてから再実行する。拒否の条件の一覧は rescue と同じで、[storage/rescue.md](../storage/rescue.md) の「既存の資産と両立しないファイル」にある。

<details><summary>根拠</summary>

- 放送の識別子の一意制約: `recordings`
- 相対パスの一意制約: `media_asset_copies (store, rel_path)`

</details>

### 前置導入前に取り込んだライブラリの移行

site の前置を自動で付ける前のバージョンでライブラリを取り込み済みなら、登録した原本のパスに前置が無く、worker が起動時に拒否する。worker と streamer を止めてから、ファイルを移動してパスを更新する。

検査の契約は docs/storage/contract.md §「rel_path の名前空間」にある。止めてから行うのは、動かしたまま `mv` すると、有効な行が一時的に実体無しと誤検出されるからである。

1. 対象行を出す。`site` は import 時に指定した site 名である。SQL の `<store>` は、`storage.stores` の FS 置き場の名前に置き換える。

   ```sql
   SELECT a.id, c.rel_path, r.site
     FROM media_assets a
     JOIN media_asset_copies c ON c.media_asset_id = a.id
     JOIN recordings r ON r.id = a.recording_id
    WHERE c.store = '<store>'
      AND c.state <> 'deleted'
      AND a.kind = 'original'
      AND c.rel_path NOT LIKE 'sites/%';
   ```

2. 各行について `{media_dir}/{rel_path}` を `{media_dir}/sites/{site}/{rel_path}` へ `mkdir -p` + `mv` する（同一 FS 内なので rename）。
3. 全ファイルの `mv` が終わったら、1 トランザクションでコピーのパスを更新する。`deleting` 状態のコピーも対象に含める。含めないと delete_reconcile が旧パスを unlink しに行き、実体無しと誤検出する。

   ```sql
   UPDATE media_asset_copies c
      SET rel_path = 'sites/' || r.site || '/' || c.rel_path
     FROM media_assets a
     JOIN recordings r ON r.id = a.recording_id
    WHERE c.media_asset_id = a.id
      AND c.store = '<store>'
      AND c.state <> 'deleted'
      AND a.kind = 'original'
      AND c.rel_path NOT LIKE 'sites/%';
   ```
4. 旧パスを指す孤児候補の行が残っていれば削除する（導出された一覧なので次パスで作り直される）。
5. `rokuban enqueue catalog-export` で新しい catalog 世代を書き、`rokuban catalog verify` で完成を確認する。以後 rescue が移行前の `rel_path` を持つ旧世代を選ばないよう、確認後に旧世代を消す。

<details><summary>根拠</summary>

- 一時的に実体無しと誤検出される有効な行: `active`
- 孤児候補の行: `orphan_files`

</details>

### 履歴は移さない

EPGStation の履歴（再放送の重複排除の種）は移さない。どのルールの履歴かが分からず、推測で結び付けると、違う番組を重複として飛ばしうるからである。移行後の最初の再放送を 1 回余分に録ることで、取り逃しを避ける。

EPGStation の履歴は番組名（括弧を除いた短い名前）・チャンネル・終了時刻だけを持ち、ルールの id を持たない。EPGStation はこれを全ルール共通で、番組名の完全一致とチャンネルの一致で比べる。Rokuban の重複排除は同じルールの録画だけを、タイトルの類似度で比べる（[ruler.md](../recording/ruler.md)「重複排除」）。

履歴をルールに結び付ける案は採らない。取り込んだルールの条件で番組名とチャンネルを評価し直せば結び付けられるが、複数のルールに合う履歴と、条件を変えたルールの履歴で誤る。誤ると、まだ録っていない回を飛ばす。取り込んだルールは重複排除が無効なので、履歴を移しても、利用者が重複排除を有効にするまで効かない。

<details><summary>根拠</summary>

- 重複排除の実装: `internal/store/pgstore/rulerpass.go`
- 比較対象を決める列: `recordings.rule_id`
- ライブラリ import が使う登録: `internal/inplace.Register`
- EPGStation の履歴: `RecordedHistory`（`name` / `channelId` / `endAt`）。比べる処理は `ProgramDB.createOverlapQueryStr`、記録する処理は `RecorderModel` の録画完了時（ルール予約で、時刻指定でない場合だけ）
- EPGStation の履歴の保持期間: `recordedHistoryRetentionPeriodDays`（既定 90 日）

</details>
