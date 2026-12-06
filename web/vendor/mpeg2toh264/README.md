# vendor/mpeg2toh264

Rokuban の Web 本番依存として、MPEG-2 放送 TS を扱う [@mpeg2toh264/player](https://github.com/fetburner/mpeg2toh264) を同梱する。npm には公開されていないため、ビルド済みの `player/dist` をコミットする。

## 入手元と理由

Rokuban fork の `rokuban` ブランチは [tsukumijima/mpeg2toh264](https://github.com/tsukumijima/mpeg2toh264) の `main` を土台にしている。otya128 版では、パケット欠けで途切れた AAC フレームの後続バイトが次の PES と結合し、Chrome の音声デコーダーが `PIPELINE_ERROR_DECODE` で停止することがあった。tsukumijima 版はこの欠けをまたぐ再生を改善している。ビルド対象は [commit `d1c19daf4162a6d06deb7a810239f0893eba670f`](https://github.com/fetburner/mpeg2toh264/commit/d1c19daf4162a6d06deb7a810239f0893eba670f) に固定する。

### Rokuban の変更

- `follow`: 録画中のファイルに追従する。`follow: true` のとき、応答終端や HTTP 416 で読み取りを終えず、再度開いて読み続ける。長さも更新する。`follow: false` の挙動は変えない。
- `zeroAtFirstVideo`: 時刻 0 を、選んだサービスの最初の映像 PES の PTS に置く。章の境界と再生位置は、この点からのミリ秒である。`currentTime`、`seekable`、シーク、`private_stream_1/2` の `pts`、deinterlacer の時刻表がこの時間軸にそろう。0 より前の音声と private PES は出さない。既定の `false` では原点が今までどおりで、ライブはこちらを使う。
- シーク中のシーク: worker に読み直しを頼んでから、その読み直しの最初のメディアがバッファに入るまでは、`video.buffered` の中へのシークでも読み直しを頼む。その間に見えるバッファは、これから捨てられるためである。捨てられたメディアに着地したシークが、最初のメディアが入ってもまだ終わっていなければ、同じ時刻へもう一度シークする。ただし、その時刻がバッファの中にある場合に限る。実 Chrome 158 では、途中でメディアを捨てられたシークは、同じメディアが入り直しても `seeking` のまま止まる（`smoke/seek-during-seek.mjs` で測定）。
- `PrivateStream.pts` の契約: PTS を持たない `private_stream_2`（文字スーパー）の PES に添える時刻の規則を、doc comment と README に書いた。規則は otya128 版の `65d2a7b` が実装したもので、挙動は変えていない。

## 同梱しないもの

上流の `packages/yadif`（LGPL-2.1-or-later）は同梱しない。インターレースの解除は、Mesa から移植した `web/vendor/mesa-deint`（MIT）を、`web/src/lib/deinterlace.ts` から player の `deinterlacer` に渡す。

## 再ビルドと上流更新

`build.sh` は固定した fork の commit を `.cache/mpeg2toh264-src` に checkout し、Rust テスト、WASM ビルド、Node の入力読み込みテスト、player ビルドの順に実行する。どれかが失敗したら、コミット済みの player と notice を更新しない。Rust の wasm ターゲット、`wasm-bindgen` CLI 0.2.126、Node.js、npm が必要。検証した rustc は 1.99.0 で、rustc 自体は固定していない。Cargo home と source checkout のパスは WASM ビルドで `/cargo` と `/mpeg2toh264` に remap する。別の版では出力のバイト列が変わる可能性がある。

上流を更新するときは、fork の `rokuban` ブランチを tsukumijima の新しい `main` へ追随させ、「Rokuban の変更」の commit を載せ直す。その完全な commit SHA を `build.sh` の pin とともに更新し、再ビルドしてテスト・notice を確認する。WASM に入る Rust crate の一覧とライセンス全文も、同じソース checkout と Cargo.lock から `build.sh` が再生成する。

## 確認

- `node web/vendor/mpeg2toh264/smoke/follow.mjs` は Chrome で、伸びていく 40 秒の TS を配り、`follow: false` と `follow: true` の再生を比較する。ffmpeg、ffprobe、Google Chrome、`web/` での依存インストールが必要。既定では実 Chrome を画面付きで起動する。CI や画面のない環境では `MPEG2TOH264_CHROME_PATH=/path/to/chrome MPEG2TOH264_HEADLESS=1` を明示して実行できる。
- `node web/vendor/mpeg2toh264/smoke/time-zero.mjs` は、合成 TS の目印を Chrome で読み戻して時刻の原点を検査する。先頭が P 画面や開いた GOP の I 画面から始まる変種も含む。`--recording FILE --boundaries MS,... --out DIR` を付けると実録画の章境界で、表示された絵が何フレームずれたかを報告する。画像は DIR に書き、録画は repo に入れない。
- `node web/vendor/mpeg2toh264/smoke/seek-during-seek.mjs` は Chrome で 40 秒の TS を再生する。バッファの外へ 1 回目のシークをし、その `seeking` のリスナーの中で、バッファの中へ 2 回目のシークをする。MediaSource を worker に置く場合とページに置く場合の両方で、2 回目のシーク先から再生が進むことを確かめる。必要なものと環境変数は `follow.mjs` と同じである。
- 壊した dist で検査するには、別途作った dist を `MPEG2TOH264_PLAYER_DIST=/path/to/broken/dist` に指定する。失敗して終了コード 1 になることを確認する。
- `dist` に含む worker は WASM を data URL として内包する。source map は同梱しない。
