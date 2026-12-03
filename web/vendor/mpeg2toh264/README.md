# vendor/mpeg2toh264

ブラウザで放送 TS（MPEG-2 映像 + AAC）を再生するため、[otya128/mpeg2toh264](https://github.com/otya128/mpeg2toh264) の `packages/player` を commit `7b008c6`（MIT）からビルドして同梱する。npm には公開されていないため、ビルド済みの `player/dist` をコミットする（CI に Rust が無いため）。

- 同梱しないもの: `packages/yadif`（LGPL）。インターレース解除は Mesa から移植した `vendor/mesa-deint`（MIT）を `deinterlacer` に渡す（`src/lib/deinterlace.ts`）。
- パッチ `patches/0001-follow-growing-input.patch`: 録画中のファイルへの追従。`follow: true` のとき、応答の終端と 416 で終わらず開き直して読み続け、長さも更新する。`follow: false` の挙動は変えない。
- パッチ `patches/0002-discard-audio-frames-cut-by-loss.patch`: TS のパケットが欠けたとき、欠けで終わりを失った AAC のフレームを捨てる。放送の音声の PES はフレームの途中で終わるので、捨てなければ次の PES のバイトとつながり、Chrome の音声デコーダーが拒んで再生が止まる（`PIPELINE_ERROR_DECODE`）。抜けた分は上流の音の穴埋めが埋める。テストは上流の `tests/streaming.rs` の `a_frame_cut_off_by_lost_packets_is_not_joined_to_what_follows`。
- 再ビルド: `web/vendor/mpeg2toh264/build.sh`。ビルドの前に上流のテスト（`cargo test -p mpeg2toh264`）を回し、パッチがライブラリを壊していれば止まる。上流の clone は `.cache/mpeg2toh264-src` に置く。要 Rust（`wasm32-unknown-unknown`）、`wasm-bindgen` 0.2.126 の CLI、Node。
- 確認: `node web/vendor/mpeg2toh264/smoke/follow.mjs`。ffmpeg、Google Chrome、`web/` で `corepack pnpm install` 済みが必要。Chrome を画面付きで起動する。
- 判定が効くことの確認: `MPEG2TOH264_PLAYER_DIST=<別の dist> node ...` で、壊した build を指定して 1 で落ちることを見る。
- wasm は worker の中に data: URL で埋め込まれているので、`dist` だけで動く。
- 確認したのは Chrome のみ。Firefox と Safari は未確認。
