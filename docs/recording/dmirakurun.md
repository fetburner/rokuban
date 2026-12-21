> [recording.md](../recording.md) §1 の一部。索引から辿る。

## DMirakurun を MMT/TLV の候補として見た判定（§1 の一部）

DMirakurun は録画の供給元にはならない。チューナーの API だけを持ち、予約・録画・保存のイベントを持たないからである。候補になるのは、mirakc の上流のチューナーとして BS4K を TS に変換して渡す構成だけである。この構成でも、正当に使える BS4K の原本で確かめるまで、実機の対応も完全な録画も主張しない。今は採らず、下の条件が揃ったら測り直す。

### 何を持ち、何を持たないか

DMirakurun は Mirakurun のフォークで、TSMF と TLV・MMT を解析する。チューナー・番組表・ストリームの API は Mirakurun と互換で、ストリーム単位の API が加わる。録画の予約・録画物・保存のイベントの API は無い。

| 項目 | DMirakurun 4.1.5-d1 | 実測 |
|---|---|---|
| チューナーの API | Mirakurun 互換。BS4K のチャンネル種別と受信経路が加わる | 未実測 |
| 番組表 | TLV の番組情報（MH-EIT など）を自分で解析し、番組の API で返す | 未実測 |
| ストリームの形式 | TLV のまま、または外部の変換器で TS にして返す | 未実測 |
| TS への変換 | 外部の変換器（dantto4k など）を呼ぶ。変換器は同梱しない | 未実測 |
| 復号 | 外部の復号器を呼ぶ。`decode=0` を付けると復号器を外す | 未実測 |
| 録画の予約・録画物・保存のイベント | 無い | ソースで確認 |

[供給元に要求する契約](delegation.md)「供給元に要求する契約」と照らすと、満たすのはチューナーと番組表だけである。予約・保存先・録画の状態・長さ・SHA-256・途中からの取得・削除・イベントは満たさない。チューナーの API を持つことは、録画を任せられる根拠にならない。

<details><summary>根拠</summary>

- 確かめた版: `jp-dtv-4k/DMirakurun` の 4.1.5-d1（commit 7a98eb8）
- API の一覧: `src/Mirakurun/api` 以下。`channels`・`services`・`programs`・`tuners`・`events`・`streamids`・`iptv`・`jobs` で、録画の経路は無い
- 形式の選び方: `src/Mirakurun/StreamFilter.ts` の `_createTlvFilter`。TS を返すのは `format=ts` で変換器があるときだけ
- `decode=0` で復号器を外す: `src/Mirakurun/TLVDecoder.ts`
- 変換器の番組情報の写し方: `nekohkr/dantto4k`（commit 6bf8cdf）の `src/remuxerHandler.cpp`。MH-EIT・MH-SDT・MH-TOT を TS の EIT・SDT・TOT に写す

</details>

### 構成の候補

上流のチューナーにする構成だけが、録画の契約を mirakc に残せる。

| 構成 | 録画の契約 | 判定 |
|---|---|---|
| DMirakurun を供給元にする | 予約・録画物・イベントを Rokuban が作り直す | 採らない |
| mirakc の上流のチューナーにし、TLV のまま渡す | mirakc は TS しか解析しないので番組表が作れない | 採らない |
| mirakc の上流のチューナーにし、TS に変換して渡す | mirakc の契約のまま | 候補 |

mirakc は上流の Mirakurun 互換のサーバーを、チューナーのコマンドとして使える。mirakc の main は BS4K のチャンネル種別を持つ。TS に変換して渡せば、録画物は TS で、原本の形式は増えない。

<details><summary>根拠</summary>

- 確かめた mirakc: `mirakc/mirakc` の main（commit 3f1b8fd、2026-12-17）
- 上流のチューナー: mirakc の `docs/config.md` の `tuners`（上流の連鎖は非対応、チューナーとしては使える）
- BS4K の種別: `mirakc-core/src/models.rs` の `ChannelType`
- TS 以外を解析しないこと: mirakc のソースに TLV と MMT を扱う箇所が無い
- 供給元を作り直す案を採らない理由: [供給元に要求する契約](delegation.md)「供給元に要求する契約」の末尾

</details>

### 候補の構成で変わるもの

原本の形式は TS のままなので、形式の層は変えない。変わるのはチャンネル種別を列挙する共通層である。今の Rokuban は BS4K のサービスを番組表の同期で捨て、DB の制約も 4 種別に限っている。

| 変える所 | 層 | 規模 |
|---|---|---|
| チャンネル種別の DB の制約 | frozen（migrations） | PostgreSQL の 4 表と MySQL のスキーマ |
| API の種別の列挙 | common | OpenAPI の 12 か所 |
| 番組表の同期・チューナーの容量・カタログの復元 | common | Go の 4 ファイル |
| EPGStation の取り込み | adapter | BS4K を落とす警告を外す |
| 画面の種別の表示と絞り込み | 表示 | web の 6 ファイル |
| 派生物と再生 | 形式ごとの表示 | HEVC の再生と派生物の生成の確認 |

依存先のリスクは 3 つある。DMirakurun は Mirakurun の小さなフォークで、本家の更新に追従する保証が無い。変換器も別の小さなプロジェクトである。変換器が番組情報・時刻・字幕をどこまで正しく写すかは、録画の開始と終了の追従に直に効く。復号はエッジの外部ツールの責務のままで、Rokuban は関与しない。

<details><summary>根拠</summary>

- 番組表の同期で捨てる所: `internal/worker/epg.go` の `validChannelTypes`
- DB の制約: `internal/db/migrations/00001_baseline.sql` の `channel_type` の CHECK
- 種別を数えた方法: Go・OpenAPI・web で `SKY` を列挙している箇所
- 形式を足すときの層: [原本の形式を足すときに変えてよい範囲](delegation.md)「原本の形式を足すときに変えてよい範囲」
- 復号の責務: [B-CAS 復号の責務境界](bcas.md)

</details>

### 測り直す条件

次の 3 つが揃ったら、候補の構成を測る。

- 正当に使える BS4K の原本、または録画の結果を再現できる正当なサンプルがある
- mirakc の pin が BS4K のチャンネル種別を持つ版になっている
- 変換器と DMirakurun の版を固定できる

測るのは次のことである。どれかが満たせなければ、候補の構成も採らない。

- mirakc が変換後の TS から番組表を作り、番組の境界で録画を始めて止める
- 録画の契約の conformance が、上流のチューナーを挟んでも通る
- TS の検査器が、変換後の TS を締切の 6 時間に収まる速さで読み、ドロップと破損を数える
- 派生物の生成とブラウザでの再生、CM 検出のツールが変換後の TS を読める

それまでは実装しない。4K の対応、今の TS の経路の変更、リリース版で使えない API への依存は、この判定の範囲の外である。
