# vendor/mpeg2toh264

ブラウザで放送 TS（MPEG-2 映像 + AAC）を再生するため、[otya128/mpeg2toh264](https://github.com/otya128/mpeg2toh264)（MIT）の `packages/player` をビルドして同梱する。ビルドするのは fork [fetburner/mpeg2toh264](https://github.com/fetburner/mpeg2toh264) の `rokuban` ブランチで、[tsukumijima/mpeg2toh264](https://github.com/tsukumijima/mpeg2toh264) の `main` に Rokuban の変更を commit として載せたもの。npm には公開されていないため、ビルド済みの `player/dist` をコミットする（CI に Rust が無いため）。

- 同梱しないもの: `packages/yadif`（LGPL）。インターレース解除は Mesa から移植した `vendor/mesa-deint`（MIT）を `deinterlacer` に渡す（`src/lib/deinterlace.ts`）。
- tsukumijima を土台にする理由: otya128 の全 commit を取り込んだうえで、パケット欠けからの回復が入っている。otya128 のままでは、欠けで終わりを失った AAC のフレームが次の PES のバイトとつながり、Chrome の音声デコーダーが拒んで再生が止まる（`PIPELINE_ERROR_DECODE`）。
- Rokuban の変更（`rokuban` ブランチの tsukumijima より後の commit）: 録画中のファイルへの追従。`follow: true` のとき、応答の終端と 416 で終わらず開き直して読み続け、長さも更新する。`follow: false` の挙動は変えない。テストは `tools/test-range-reading.mjs`。
- 再ビルド: `web/vendor/mpeg2toh264/build.sh`。`build.sh` の `commit` に固定した fork の commit を `.cache/mpeg2toh264-src` に clone してビルドする。ビルドの前にライブラリのテスト（`cargo test -p mpeg2toh264`）と入力の読み込みのテスト（`npm run test:range-eof`）を回し、落ちれば止まる。要 Rust（`wasm32-unknown-unknown`）、`wasm-bindgen` 0.2.126 の CLI、Node。
- tsukumijima の更新を取り込む: fork の `rokuban` を tsukumijima の `main` の新しい commit へ rebase して push し、`build.sh` の `commit` をその先頭に上げて再ビルドする。
- 確認: `node web/vendor/mpeg2toh264/smoke/follow.mjs`。ffmpeg、Google Chrome、`web/` で `corepack pnpm install` 済みが必要。Chrome を画面付きで起動する。
- 判定が効くことの確認: `MPEG2TOH264_PLAYER_DIST=<別の dist> node ...` で、壊した build を指定して 1 で落ちることを見る。
- wasm は worker の中に data: URL で埋め込まれているので、`dist` だけで動く。
- 確認したのは Chrome のみ。Firefox と Safari は未確認。
