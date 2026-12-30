# vendor/mpeg2toh264

Rokuban の Web 本番依存として、MPEG-2 放送 TS を扱う [@mpeg2toh264/player](https://github.com/fetburner/mpeg2toh264) を同梱する。npm には公開されていないため、ビルド済みの `player/dist` をコミットする。

## 入手元と理由

Rokuban fork の `rokuban` ブランチは [tsukumijima/mpeg2toh264](https://github.com/tsukumijima/mpeg2toh264) の `main` を土台にしている。otya128 版では、パケット欠けで途切れた AAC フレームの後続バイトが次の PES と結合し、Chrome の音声デコーダーが `PIPELINE_ERROR_DECODE` で停止することがあった。tsukumijima 版はこの欠けをまたぐ再生を改善している。ビルド対象は [commit `dd3ac7cfb5623ea545e0e8f3d4ee552da6a1ca8b`](https://github.com/fetburner/mpeg2toh264/commit/dd3ac7cfb5623ea545e0e8f3d4ee552da6a1ca8b) に固定する。

### Rokuban の変更

- `follow`: 録画中のファイルに追従する。`follow: true` のとき、応答終端や HTTP 416 で読み取りを終えず、再度開いて読み続ける。長さも更新する。`follow: false` の挙動は変えない。
- `zeroAtFirstVideo`: 時刻 0 を、選んだサービスの最初の映像 PES の PTS に置く。章の境界と再生位置は、この点からのミリ秒である。`currentTime`、`seekable`、シーク、`private_stream_1/2` の `pts`、deinterlacer の時刻表がこの時間軸にそろう。0 より前の音声と private PES は出さない。既定の `false` では原点が今までどおりで、ライブはこちらを使う。原点と PES の PTS の前後は 33 ビットの一周をまたいで比べ、原点より一周の半分未満だけ手前にある PTS を原点より前とする。シークは最初のセッションが決めた原点を引き継ぐ。録画の途中で PTS が一周していても、一周より後へシークして読んだ映像と音声は原点より後に置かれる。`lastVideoTimestamp` も同じく一周をまたいで比べ、スライスの最初の映像の PTS から最も進んだ PTS を返す。Rust のテストでは、`time_zero.rs` の `a_session_anchored_before_the_wrap_places_what_comes_after_it` と `sound_that_began_before_the_wrap_is_cut_at_an_origin_after_it`、`mpegts.rs` の `the_video_end_is_after_the_wrap_when_the_slice_spans_it` がこの比べ方を固定している。一周を考えずに PTS を数として比べると、一周より後へのシークでシーク先から再生が進まない（`smoke/seek-after-pts-wrap.mjs` で測定）。
- シーク中のシーク: worker に読み直しを頼んでから、その読み直しの最初のメディアがバッファに入るまでは、`video.buffered` の中へのシークでも読み直しを頼む。その間に見えるバッファは、これから捨てられるためである。読み直しが始まるまでは前の変換がバッファを埋め続けるので、バッファの外へのシークでも、これから捨てられるメディアに着地することがある。そこで、読み直しの最初のメディアがバッファに入った時点でシーク先がバッファの中にあれば、着地したかどうかに関わらず、同じ時刻へもう一度シークする。まだ無ければ、シーク先がバッファに入ってから同じようにする。ただし、最初のメディアが入ってから、このシークし直しをするまでの間に `seeked` が来れば、何もしない。最初のメディアが入る前に来た `seeked` は、これに当たらない。Chrome 158 では、途中でメディアを捨てられたシークは、同じメディアが入り直しても `seeking` のまま止まる。着地した後に捨てられたときは、復号済みの数フレームだけを再生して止まる（`smoke/seek-during-seek.mjs` で測定）。このシークし直しのため、1 回のシークで `seeking` が 2 度出ることがある。1440x1080 の合成 TS で、バッファの外へシークを 36 回繰り返すと、22 回で 2 度出た（変更前の同梱版では 0 回。Chrome 159 の headless で測定）。再生が進むまでの時間は、変更後のほうが長かった。12 回のシークを 3 組測ると、組ごとの中央値は変更前が 1089、1097、998 ms、変更後が 1115、1156、1039 ms だった。
- 音声の切替: `selectAudio` と `selectDualMono` が、これから変換する分だけでなく、バッファの中の音声も選んだ音声に置き換える。以前は先読み済みの分が前の音声のまま残り、先読みを聴き終えるまで替わらなかった。session がサービスの音声をすべて並行して読み、フレームを 16 MB まで保持する。切り替えるときは、保持したフレームから音声だけの fMP4 を作り直して上書きするので、TS の読み直しと映像の変換は起きない。映像と音声は別の SourceBuffer に入れる。1 つの SourceBuffer に入れて音声だけを上書きすると、Chrome がバッファの映像も捨て、映像が 4.7〜8.6 秒止まった（Chromium 158 で測定）。
- 音声の周波数の変化: サンプリング周波数が変わるところで、音声の時刻を数え直す。音声の時刻はフレームの数で数えるので、以前は出力済みの分まで新しい周波数の長さとして読んでいた。48 kHz から 32 kHz へ替えると音声が後ろへ、逆では前へずれ、バッファの外へシークするまで続いた。2 つの周波数のフレームは境目がそろわないので、重なった分はフレーム単位で捨て、空いた分は既存の規則で埋める。端数は数え直しの起点に足す。1 つの PES の途中で変わるときは、変わる前と後のフレームを分けて数える。以前は PES の全部を先頭のフレームの周波数で数えていたので、そこから先の音声が 1〜75 ms ずれた（1 PES が 3〜8 フレームの合成 TS で測定）。Rust のテストは `audio_rate.rs` で、選んで替えた場合と、同じ音声の周波数が PES の境目と途中で変わる場合を固定している。
- 途切れた後の音声の切替: 再生が 2 度以上途切れた後は、音声を置き換えてから、今の位置へシークする。Chrome は再生が途切れるたびに、先に復号する量を増やす。途切れていなければ約 0.29 秒だった遅れが、1 度で 0.89 秒、その後は 1.7 秒、3.1 秒と延びた（Chromium 158 で測定）。シークはこの分を捨てるが、復号し直す間は再生が止まる。止まった時間は 320x180 で最大 0.08 秒、1440x1080 をソフトウェアで復号したときは 0.05〜1.3 秒だった。1 度だけ途切れたときは、遅れが 1 秒に届かないのでシークしない。
- `PrivateStream.pts` の契約: PTS を持たない `private_stream_2`（文字スーパー）の PES に添える時刻の規則を、doc comment と README に書いた。規則は otya128 版の `65d2a7b` が実装したもので、挙動は変えていない。

## 同梱しないもの

上流の `packages/yadif`（LGPL-2.1-or-later）は同梱しない。インターレースの解除は、Mesa から移植した `web/vendor/mesa-deint`（MIT）を、`web/src/lib/deinterlace.ts` から player の `deinterlacer` に渡す。

## 再ビルドと上流更新

`build.sh` は固定した fork の commit を `.cache/mpeg2toh264-src` に checkout し、Rust テスト、WASM ビルド、Node の入力読み込みテスト、player ビルドの順に実行する。どれかが失敗したら、コミット済みの player と notice を更新しない。Rust の wasm ターゲット、`wasm-bindgen` CLI 0.2.126、Node.js、npm が必要。検証した rustc は 1.100.1 で、rustc 自体は固定していない。Cargo home と source checkout のパスは WASM ビルドで `/cargo` と `/mpeg2toh264` に remap する。別の版では出力のバイト列が変わる可能性がある。

上流を更新するときは、fork の `rokuban` ブランチを tsukumijima の新しい `main` へ追随させ、「Rokuban の変更」の commit を載せ直す。その完全な commit SHA を `build.sh` の pin とともに更新し、再ビルドしてテスト・notice を確認する。WASM に入る Rust crate の一覧とライセンス全文も、同じソース checkout と Cargo.lock から `build.sh` が再生成する。

## 確認

- `node web/vendor/mpeg2toh264/smoke/follow.mjs` は Chrome で、伸びていく 40 秒の TS を配り、`follow: false` と `follow: true` の再生を比較する。ffmpeg、ffprobe、Google Chrome、`web/` での依存インストールが必要。既定では実 Chrome を画面付きで起動する。CI や画面のない環境では `MPEG2TOH264_CHROME_PATH=/path/to/chrome MPEG2TOH264_HEADLESS=1` を明示して実行できる。
- `node web/vendor/mpeg2toh264/smoke/time-zero.mjs` は、合成 TS の目印を Chrome で読み戻して時刻の原点を検査する。先頭が P 画面や開いた GOP の I 画面から始まる変種も含む。`--recording FILE --boundaries MS,... --out DIR` を付けると実録画の章境界で、表示された絵が何フレームずれたかを報告する。画像は DIR に書き、録画は repo に入れない。
- `node web/vendor/mpeg2toh264/smoke/seek-during-seek.mjs` は Chrome で 40 秒の TS を再生する。バッファの外へ 1 回目のシークをし、その `seeking` のリスナーの中で、バッファの中へ 2 回目のシークをする。2 回目のシーク先から再生が進むことを確かめる。続けて、変換中にバッファの終端のすぐ先へシークすることを 36 回繰り返し、毎回再生が進むことを確かめる。どちらも、MediaSource を worker に置く場合とページに置く場合の両方で見る。変更前の同梱版では、36 回のうち worker で 6 回、ページで 5 回止まった（Chromium 158 の headless で測定）。必要なものと環境変数は `follow.mjs` と同じである。
- `node web/vendor/mpeg2toh264/smoke/seek-after-pts-wrap.mjs` は、`ffmpeg -output_ts_offset` で途中に PTS の一周を入れた 40 秒の TS を、`zeroAtFirstVideo: true` の player で再生する。ffprobe は一周を補正した PTS を出すので、PES ヘッダの生の PTS を読み、一周が 2 つのシーク先の間にあることを確かめてから始める。シーク先はどちらもバッファの外に置き、一周より前（16 秒）と後（32 秒）へシークする。シーク先から再生が進むことを、MediaSource を worker に置く場合とページに置く場合の両方で確かめる。一周を考えずに比べる dist でも一周より前へのシークは通るので、落ちるのは後へのシークだけである。必要なものと環境変数は `follow.mjs` と同じである。
- 壊した dist で検査するには、別途作った dist を `MPEG2TOH264_PLAYER_DIST=/path/to/broken/dist` に指定する。失敗して終了コード 1 になることを確認する。
- `dist` に含む worker は WASM を data URL として内包する。source map は同梱しない。
