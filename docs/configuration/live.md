> [configuration.md](../configuration.md) §スキーマ構造のうち、live と HW エンコードの節。索引から辿る。

### live

ライブのルートを登録するのは streamer ロールだけである。キーは、ライブを有効にするかと、チューナーの優先度の 2 つだけである。

中継は mirakc の放送 TS をそのまま返し、ffmpeg を使わない。そのため、ライブを有効にしても、ffmpeg の無い公式イメージで streamer を起動できる。

`live.enabled` だけは `GET /api/capabilities` の `live` にも出る。フロントは config を読めず、これが無いと無効な機能への入口を出し続けるためである。ロール分割構成でも config ファイルは共有する（[keys.md](keys.md)「関心事別にセクションを切る」）ので、値はそのまま公開面に写し、streamer には問い合わせない（不変条件 1）。

この値を返すのは api ロールのプロセスに限らない。REST の生成ルートはロールで絞られないので、HTTP を持つどのプロセスに聞いても同じ答えになる。そうしないとロールごとに答えが割れる（[api/rest.md](../api/rest.md)「機能の有効/無効は能力 API で観測する」）。答えが表すのは常に「この config が有効か」であり、**「api の config では有効だが streamer を動かしていない」構成では入口が出る**（押した先は中継の 404）。

#### チューナーの優先度

ライブの優先度は、録画より低く保つ。Rokuban はこの不等式を強制しない。

`live.tuner_priority` は mirakc への X-Mirakurun-Priority である。チューナーが足りないときに録画を勝たせるため、ruler が生成する schedule の既定 priority（10）より低くする（[recording.md](../recording.md) §2「チューナー調停」）。ルールの priority は DB 側（`rules.priority`、既定 10）でユーザーが自由に変えられ、ライブ側は config 側なので、両者を跨いで比較検証する権威がどちらにも無い。ユーザーがルールの priority を 0 や 1 まで下げると、この既定値のままではライブが録画に勝ってしまう。運用者が両方の値を意識して選ぶ前提とする。

### encode の HW エンコード

構造化するのは、追加引数では届かない位置、つまり入力より前のオプションとアプリが握るスケール filter だけである。コーデック指定より後ろのオプションは既存の追加引数で足りるので構造化しない。

`extra_args` が既に出ている位置は既存のキーで足りる。`-global_quality / `-cq` / `-q:v` のような品質オプションもこれに当たり、キー化しない。

| キー | 説明 |
|---|---|
| `encode.profiles[].scaler` | スケール filter の系統名 |
| `encode.profiles[].deinterlace` | インターレース解除の系統スイッチ |
| `encode.profiles[].qp` | `-qp`（品質指定） |
| `encode.profiles[].hwaccel` | プロファイル毎の `-i` 前置ブロック |
| `encode.profiles[].input_extra_args` | `-i` 直前の追加引数 |
| `encode.profiles[].extra_args` | 既存キー（改名なし） |
| `encode.profiles[].subtitles` | `webvtt` のみ |
| `encode.profiles[].cut` | カット版を出力するか（[cut.md](cut.md)「カット版」） |

字幕は、`encode.profiles[].subtitles` が原本の ARIB 字幕を encoded ファイル隣の `.vtt` サイドカーに出力する。libaribcaption 入りの ffmpeg が必要で、無ければ起動エラーになる。

起動エラーになる組み合わせは次の通り。矛盾していて実行時に決められない設定である。

- `crf` と `qp` の同時指定（優先順位を実行時に決めさせない）
- 未知の `scaler`
- `height` が 0 なのに `scaler` を書く
- `hwaccel` ブロックがあるのに `kind` が空
- `crf`・`qp` の負値

#### scaler・deinterlace・hwaccel

filter の文字列は直接書かせず、系統名と真偽値で指定する。hwaccel はプロファイルごとに置く。

`scaler` は系統名を取り、`-vf` の filter 文字列そのものは受け付けない。既定は `""`（= `software`）で、許す値は `software` と `vaapi` のみである。qsv / cuda はこの環境の ffmpeg で `scale_qsv` / `scale_cuda` の綴りを確認できておらず未検証のため、除外してある。`height` が 0 のときに書くと起動エラーになる。

`deinterlace` の既定は `false`（現行互換）である。`true` なら `scaler` から software=`yadif` / vaapi=`deinterlace_vaapi` を導出し、scale があれば解除の後ろに連結する。bool にして filter の実体を `scaler` から導出するのは、矛盾した設定を表現できないようにするためである。`scaler: software` なのに `deinterlace_vaapi` を書く設定や、`-vf` を別名で自由に書く設定がその例である。`deinterlace: false`（省略）のときは、生成する argv を従来から変えない。

`encode.profiles[].hwaccel` は、プロファイル毎の `-i` 前置ブロックで、`kind` は必須、`device` と `output_format` は任意である。VOD はプロファイルごとに入力を開き直すため、プロファイル単位で持たせられる。

`encode.profiles[].input_extra_args` は、`-i` の直前に追加する引数である。

device ノードのマウントはデプロイ側の仕事である（k8s `resources.limits` / Docker `--device`）。`hwaccel.device` の存在は起動時に検査しない。検査すると公式イメージや device の無い CI が落ちる。無い device を書いたプロファイルは、ジョブの失敗として現れる。

#### argv の順序

ffmpeg の argv は、アプリ所有の先頭、入力側の引数、入力、変換、出力側の引数、アプリ所有の末尾の順に並ぶ。

順序は次の通り。

```
-hide_banner -nostats -y                                      # アプリ
[-hwaccel K] [-hwaccel_device D] [-hwaccel_output_format F]   # hwaccel ブロック
[input_extra_args…]                                            # ユーザー（入力側）
-i INPUT                                                       # アプリ
-c:v VC -c:a AC
[-vf <deinterlace[, scaler が決めた scale]>]                   # deinterlace=true または height>0 のときだけ、常に 1 個
[-crf N | -qp N] [-preset P]
[extra_args…]                                                  # ユーザー（出力側）
-f CONTAINER -progress pipe:1 -loglevel error OUTPUT           # アプリ所有の末尾
```

`extra_args` は、コーデック・品質・スケールの指定の後、アプリ所有の末尾の前に置く。`-f` は [cut.md](cut.md)「追加引数の許可リスト」に含まれないので、利用者の引数でコンテナを替えることはできない。
